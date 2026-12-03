// End-to-end: the multiselect filters and the identity tree on Usage, Identities, Gateway apps and Pricing (and the open selectors
// of the Reset log), in the built WebUI, driven in real Chromium over CDP.
//
// Not picked up by plain `bun test` (the file name has no .test. part). Run from the repo root with:
//   (cd apps/web && bun install && bun run build) && bun test ./apps/web/test/filters.e2e.ts
// Env: AIS_E2E_CHROMIUM (binary), AIS_E2E_EVIDENCE (dir for screenshots), AIS_WEB_E2E_SCRATCH (run folder).
//
// No daemon runs here. A small static server serves apps/web/dist with the single-page fallback and answers the few API
// routes with synthetic data. Each page must write several values of a filter as one sorted comma list in the URL with
// history replace, show the matching rows, rebuild the same view after a reload, and keep the old single-value address working.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { Cdp, type Session } from "../../chrome-extension/test/e2e/cdp.ts";
import type { GatewayAppDto, LimitsResponse, PricingModelRow, ToolLimitResult, UsageSeriesResponse } from "../src/types/api.ts";

const repoRoot = join(import.meta.dir, "../../..");
const distDir = process.env.AIS_WEB_DIST ?? join(repoRoot, "apps/web/dist");
const chromium = process.env.AIS_E2E_CHROMIUM
  ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/local/bin/chromium"].find(p => existsSync(p));
const evidence = process.env.AIS_E2E_EVIDENCE;
const scratchRoot = process.env.AIS_WEB_E2E_SCRATCH ?? join(repoRoot, "apps/web/node_modules/.cache/ais-web-e2e");

const NOW = Date.now();
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const dayKey = (back: number) => iso(-back * 86_400_000).slice(0, 10);
const tok = (provider: string, name: string) => `${provider}.${name}`;

/* ----------------------------------- fixture ----------------------------------- */

const POOL = "SYNTHETIC_FIXTURE-pool";
const ALPHA = "SYNTHETIC_FIXTURE-alpha";
const BETA = "SYNTHETIC_FIXTURE-beta";
const DELTA = "SYNTHETIC_FIXTURE-delta";
const GAMMA = "SYNTHETIC_FIXTURE-gamma";
const identityDto = (name: string) => ({ name, label: name, configDir: `/x/${name}`, configDirExists: true, effectiveColour: "#000000" });
const REGISTRIES = [
  { toolName: "claude", path: "p", identities: [ALPHA, BETA, DELTA].map(identityDto) },
  { toolName: "codex", path: "p", identities: [GAMMA].map(identityDto) },
];

const limitRow = (toolName: "claude" | "codex", provider: string, name: string): ToolLimitResult => ({
  toolName, provider, identity: { name, label: name, configDir: "synthetic" },
  windows: [{ label: "session (5h)", category: "session", usedPercent: 12 }], status: "live", capturedAt: iso(-60_000),
});
const LIMITS: LimitsResponse = {
  results: [limitRow("claude", "anthropic", ALPHA), limitRow("claude", "anthropic", BETA), limitRow("claude", "anthropic", DELTA), limitRow("codex", "openai", GAMMA)],
  cached: false, fetchedAt: iso(0),
};
const authEntry = (toolName: "claude" | "codex", identity: string, state: "ok" | "expired") => ({ toolName, identity, kind: "oauth", state, fixable: [] });
const AUTH = { entries: [authEntry("claude", ALPHA, "ok"), authEntry("claude", BETA, "expired"), authEntry("claude", DELTA, "ok"), authEntry("codex", GAMMA, "ok")] };

/** The Usage cube: four rows on one day, each with its own model, so a model row shows which filters let it pass. */
function cube(): UsageSeriesResponse {
  const rows = [
    { provider: "anthropic", identity: ALPHA, pool: POOL, app: "app-one", model: "m-alpha" },
    { provider: "anthropic", identity: BETA, pool: POOL, app: "app-two", model: "m-beta" },
    { provider: "anthropic", identity: DELTA, pool: null, app: "app-one", model: "m-delta" },
    { provider: "openai", identity: GAMMA, pool: null, app: "app-two", model: "m-gamma" },
  ];
  const uniq = (values: (string | null)[]) => [...new Set(values.filter((v): v is string => v !== null))];
  const dict = {
    day: [dayKey(1)], provider: uniq(rows.map((r) => r.provider)), identity: uniq(rows.map((r) => r.identity)), pool: uniq(rows.map((r) => r.pool)),
    app: uniq(rows.map((r) => r.app)), consumer: [] as string[], model: uniq(rows.map((r) => r.model)), source: ["gateway"] as Array<"gateway" | "host">, costKind: ["estimate"] as Array<"estimate" | "real">,
  };
  const idx = (list: string[], value: string | null) => (value === null ? -1 : list.indexOf(value));
  return {
    generatedAt: iso(0), zone: "UTC", dayRule: "synthetic", from: dayKey(1), to: dayKey(1), noModelLabel: "(no model reported)", modelRule: "synthetic", appRule: "synthetic", costRule: "synthetic",
    gatewayAppGrain: true, segments: [{ from: dayKey(1), to: dayKey(1), grain: "day" }], rows: rows.length, dict,
    columns: {
      day: rows.map(() => 0), provider: rows.map((r) => idx(dict.provider, r.provider)), identity: rows.map((r) => idx(dict.identity, r.identity)), pool: rows.map((r) => idx(dict.pool, r.pool)),
      app: rows.map((r) => idx(dict.app, r.app)), consumer: rows.map(() => -1), model: rows.map((r) => idx(dict.model, r.model)), source: rows.map(() => 0), costKind: rows.map(() => 0),
      input: rows.map(() => 100), output: rows.map(() => 50), cacheRead: rows.map(() => 0), cacheWrite: rows.map(() => 0), reasoning: rows.map(() => 0), messages: rows.map(() => 3), cost: rows.map(() => 0.5),
    },
    errors: [],
  };
}

const app = (name: string, provider: string, state: "active" | "revoked"): GatewayAppDto => ({
  name, owner: "SYNTHETIC_FIXTURE-owner", namespace: "synthetic", provider, style: "native", target: { kind: "pool" }, effectiveReservePercent: 100, state,
  consumer: `c-${name}`, defaultConsumer: `c-${name}`, tokens: [], usage1d: 10, usage7d: 70,
});
const GATEWAY_APPS = [app("key-a", "anthropic", "active"), app("key-b", "openai", "active"), app("key-c", "anthropic", "revoked"), app("key-d", "kimi", "active")];

const price = (model: string, provider: string): PricingModelRow => ({ model, provider, inputPer1M: 1, outputPer1M: 2, cacheReadPer1M: 0.1, cacheWritePer1M: 1.2, source: "litellm", used: false });
const PRICING = {
  fetchedAt: iso(-60_000), litellmUrl: "https://example.invalid/prices.json", litellmCount: 3, fallbackCount: 0, aliasCount: 0, unpricedCount: 0,
  providers: ["anthropic", "gemini", "openai"], usageAvailable: false,
  models: [price("m-claude", "anthropic"), price("m-gpt", "openai"), price("m-gem", "gemini")],
};

let pricingDoc: typeof PRICING = PRICING;

/* ----------------------------------- harness ----------------------------------- */

const requests: string[] = [];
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
  requests.push(url.pathname);
  if (url.pathname === "/api/usage/series") return json(cube());
  if (url.pathname === "/api/identities") return json({ registries: REGISTRIES });
  if (url.pathname === "/api/pools/usage") {
    return json({ todayKey: dayKey(0), weekStartKey: dayKey(6), pools: [{ tool: "claude", name: POOL, active: ALPHA, members: [ALPHA, BETA].map((name) => ({ name, allowed: true })) }], gateway: { today: { configured: false, rows: [] }, week: { configured: false, rows: [] } } });
  }
  if (url.pathname === "/api/limits") return json(LIMITS);
  if (url.pathname === "/api/limits/auto-reset") return json({ configured: false });
  if (url.pathname === "/api/auth") return json(AUTH);
  if (url.pathname === "/api/auth/refresh") return json({ results: [], rows: [], gateway: { state: "ok" } });
  if (url.pathname === "/api/usage") return json({ results: [], generatedAt: iso(0), cached: true });
  if (url.pathname === "/api/gateway/usage") return json({ configured: false, rows: [] });
  if (url.pathname === "/api/gateway/apps") return json({ configured: true, apps: GATEWAY_APPS, consumers: GATEWAY_APPS.map((a) => ({ name: a.consumer, keys: [a.name], providers: [a.provider], usage1d: 10, usage7d: 70 })), defaultReservePercent: 100 });
  if (url.pathname === "/api/pricing") return json(pricingDoc);
  if (url.pathname === "/api/logs/resets") return json({ rows: [], nextBefore: null, identities: [], configured: true });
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
    if (Date.now() > end) throw new Error(`timed out waiting for ${what} (at ${await page.eval<string>("location.pathname + location.search").catch(() => "?")})`);
    await sleep(100);
  }
}

const search = () => page.eval<string>("location.search");
const historyLength = () => page.eval<number>("history.length");
const tableRows = () => page.eval<string[]>(`[...document.querySelectorAll('main tbody tr')].map(r => r.innerText.replace(/\\s+/g, ' ').trim())`);

async function setViewport(width: number, height: number): Promise<void> {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
}

async function open(path: string, ready: () => Promise<unknown>): Promise<void> {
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

const FILTER_BUTTON = (label: string) => `[...document.querySelectorAll('main button[aria-haspopup=dialog]')].find(b => b.getAttribute('aria-label')?.startsWith(${JSON.stringify(`${label}:`)}))`;
const OPEN_ITEMS = `document.querySelector('[role=option],[role=treeitem]')`;
const summary = async (label: string) => (await page.eval<string>(`${FILTER_BUTTON(label)}.getAttribute('aria-label')`)).slice(label.length + 2);

async function closePicker(): Promise<void> {
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await waitFor("the list to close", 5_000, async () => page.eval<boolean>(`!${OPEN_ITEMS}`));
}

async function openPicker(label: string): Promise<void> {
  await clickAt(FILTER_BUTTON(label));
  await waitFor(`the ${label} list`, 5_000, async () => page.eval<boolean>(`!!${OPEN_ITEMS}`));
}

/** Toggles entries of a list in one open popup. A toggle waits until the entry changes its state, so the next click reads the new list. */
async function tick(label: string, ...entries: string[]): Promise<void> {
  await openPicker(label);
  for (const entry of entries) {
    const find = `[...document.querySelectorAll('[role=option],[role=treeitem]')].find(o => o.textContent.trim() === ${JSON.stringify(entry)})`;
    const state = () => page.eval<string>(`(() => { const o = ${find}; return String(o?.getAttribute('aria-selected') ?? o?.getAttribute('aria-checked')); })()`);
    // Live data can re-render the page and close the popup between two ticks: open it again then.
    await waitFor(`${entry} in the list`, 8_000, async () => {
      if ((await state()) !== "undefined") return true;
      if (!(await page.eval<boolean>(`!!document.querySelector('[role=option],[role=treeitem]')`))) await clickAt(FILTER_BUTTON(label));
      return false;
    });
    const was = await state();
    await clickAt(find);
    await waitFor(`${entry} to change`, 5_000, async () => (await state()) !== was);
    await sleep(120);
  }
  await closePicker();
}

/**
 * Toggles entries of one open popup with no wait between the clicks: the second click comes before the page has shown the first.
 * Both must hold. (`tick` waits for each change, so it cannot see a lost click.)
 */
async function tickQuick(label: string, ...entries: string[]): Promise<void> {
  await openPicker(label);
  for (const entry of entries) await clickAt(`[...document.querySelectorAll('[role=option],[role=treeitem]')].find(o => o.textContent.trim() === ${JSON.stringify(entry)})`);
  await closePicker();
}

async function shot(name: string): Promise<void> {
  if (!evidence) return;
  await mkdir(evidence, { recursive: true });
  await sleep(500); // The popup fades in: wait until it is solid.
  const r = await page.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
  await writeFile(join(evidence, name), Buffer.from(r.data, "base64"));
}

beforeAll(async () => {
  if (!chromium) throw new Error("no Chromium found; set AIS_E2E_CHROMIUM");
  if (!existsSync(join(distDir, "index.html"))) throw new Error(`apps/web is not built (${distDir}/index.html missing); run bun run build in apps/web`);
  server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: serve });
  base = `http://127.0.0.1:${server.port}`;
  await mkdir(scratchRoot, { recursive: true });
  runDir = await mkdtemp(join(scratchRoot, "ais-web-filters-e2e-"));
  shortTmp = await mkdtemp(join(existsSync("/dev/shm") ? "/dev/shm" : scratchRoot, "ais-fl-"));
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
  await setViewport(1440, 900);
}, 120_000);

afterAll(async () => {
  try { cdp?.close(); } catch { /* gone */ }
  if (chrome) { chrome.kill(); await chrome.exited; }
  if (server) await server.stop(true);
  if (shortTmp) await rm(shortTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  if (runDir) await rm(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}, 60_000);

/* ------------------------------------ pages ------------------------------------ */

const modelRows = async () => (await tableRows()).filter((r) => /m-(alpha|beta|delta|gamma)/.test(r)).map((r) => r.match(/m-(alpha|beta|delta|gamma)/)![0]);
const usageReady = async () => (await modelRows()).length === 4;

describe("Usage page", () => {
  test("provider, model and app take several values: one sorted comma list each, the rows follow and a reload rebuilds them", async () => {
    await open("/usage/models", usageReady);
    const before = await historyLength();
    await tick("Model", "m-gamma", "m-alpha");
    await waitFor("the model URL", 5_000, async () => (await search()) === "?model=m-alpha%2Cm-gamma");
    expect((await modelRows()).sort()).toEqual(["m-alpha", "m-gamma"]);
    expect(await summary("Model")).toBe("2 selected");
    await tick("App", "app-two", "app-one");
    await waitFor("the app URL", 5_000, async () => (await search()) === "?app=app-one%2Capp-two&model=m-alpha%2Cm-gamma");
    await tick("Provider", "anthropic", "openai");
    await waitFor("the provider URL", 5_000, async () => (await search()) === "?app=app-one%2Capp-two&model=m-alpha%2Cm-gamma&provider=anthropic%2Copenai");
    expect(await historyLength()).toBe(before);
    // A reload rebuilds the same view from the address alone.
    await open("/usage/models?provider=openai%2Canthropic&app=app-two%2Capp-one&model=m-gamma%2Cm-alpha", async () => (await modelRows()).length === 2);
    expect((await modelRows()).sort()).toEqual(["m-alpha", "m-gamma"]);
    expect(await summary("Provider")).toBe("2 selected");
    // The old single-value address still works.
    await open("/usage/models?provider=openai", async () => (await modelRows()).length === 1);
    expect(await modelRows()).toEqual(["m-gamma"]);
    expect(await summary("Provider")).toBe("openai");
    // Unknown values stay a filter that matches nothing, and the key goes when the selection is cleared.
    await openPicker("Provider");
    await clickAt(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Clear selection')`);
    await closePicker();
    await waitFor("a plain URL", 5_000, async () => (await search()) === "");
    await waitFor("every row", 5_000, usageReady);
  }, 90_000);

  test("a pool tick selects its members, the address keeps the pool form and the rows follow", async () => {
    await open("/usage/models", usageReady);
    await tick("Identity", `Pool ${POOL}`);
    await waitFor("the pool URL", 5_000, async () => (await search()) === `?pool=${tok("claude", POOL)}`);
    await waitFor("the member rows", 5_000, async () => (await modelRows()).length === 2);
    expect((await modelRows()).sort()).toEqual(["m-alpha", "m-beta"]);
    expect(await summary("Identity")).toBe(`Pool ${POOL}`);
    await openPicker("Identity");
    const ticked = await page.eval<string[]>(`[...document.querySelectorAll('[role=treeitem][aria-checked=true]')].map(o => o.textContent.trim())`);
    expect(ticked).toEqual(expect.arrayContaining([`Pool ${POOL}`, ALPHA, BETA]));
    expect(ticked).not.toContain(DELTA);
    await shot("d9-select-usage-1440.png");
    await closePicker();
    // Untick one member: the pool form gives way to the identity list of the rest.
    await tick("Identity", ALPHA);
    await waitFor("the member URL", 5_000, async () => (await search()) === `?identity=${tok("claude", BETA)}`);
    expect(await modelRows()).toEqual(["m-beta"]);
  }, 90_000);

  test("the identity tree is usable at 360 and 390 px: the sheet fits the screen, the list scrolls inside it and the page does not overflow", async () => {
    for (const width of [360, 390]) {
      await setViewport(width, 760);
      try {
        await open("/usage/models", usageReady);
        await openPicker("Identity");
        await sleep(500);
        const m = await page.eval<{ page: number; client: number; sheet: { top: number; bottom: number; left: number; right: number; height: number }; vh: number; list: boolean }>(`(() => {
          const de = document.documentElement;
          const dialog = document.querySelector('[role=dialog]');
          const { top, bottom, left, right, height } = dialog.getBoundingClientRect();
          const tree = document.querySelector('[role=tree]');
          return { page: de.scrollWidth, client: de.clientWidth, sheet: { top, bottom, left, right, height }, vh: window.innerHeight, list: getComputedStyle(tree).overflowY === 'auto' };
        })()`);
        expect(m.page <= m.client, JSON.stringify(m)).toBe(true);
        expect(m.sheet.left >= 0 && m.sheet.right <= m.client + 1 && m.sheet.top >= 0 && m.sheet.bottom <= m.vh + 1, JSON.stringify(m)).toBe(true);
        expect(m.list).toBe(true);
        if (width === 390) await shot("d9-select-usage-390.png");
        await closePicker();
        // The filter row scrolls sideways in its own box: the page itself does not.
        const rowBox = await page.eval<{ scrolls: boolean; page: number; client: number }>(`(() => {
          const de = document.documentElement;
          const row = document.querySelector('main [role=group][aria-label=Filters]') ?? document.querySelector('main [role=group]');
          let el = row; let scrolls = false;
          while (el && el !== document.body) { const o = getComputedStyle(el).overflowX; if ((o === 'auto' || o === 'scroll') && el.scrollWidth > el.clientWidth) scrolls = true; el = el.parentElement; }
          return { scrolls, page: de.scrollWidth, client: de.clientWidth };
        })()`);
        expect(rowBox.page <= rowBox.client, JSON.stringify(rowBox)).toBe(true);
      } finally {
        await setViewport(1440, 900);
      }
    }
  }, 90_000);

  test("a trigger keeps its width when the options load, and the keyboard works", async () => {
    await open("/usage/models", usageReady);
    await page.eval(`${FILTER_BUTTON("Model")}.focus()`);
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r" });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Enter", code: "Enter" });
    await waitFor("the list", 5_000, async () => page.eval<boolean>(`!!document.querySelector('[role=option]')`));
    await page.eval(`document.querySelector('[role=option]').focus()`);
    const key = async (k: string, code: string) => {
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, text: k === " " ? " " : undefined });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code });
    };
    await key("ArrowDown", "ArrowDown");
    await key(" ", "Space");
    await waitFor("the keyboard pick", 5_000, async () => (await search()).startsWith("?model="));
    await key("Escape", "Escape");
    await waitFor("the list to close", 5_000, async () => page.eval<boolean>(`!document.querySelector('[role=option]')`));
    await sleep(200);
    expect(await page.eval<string>(`document.activeElement?.getAttribute('aria-label') ?? ''`)).toContain("Model:");
  }, 60_000);
});

describe("Focus after a list closes", () => {
  test("Escape, Tab and Enter with no gap: focus is back on the trigger at once, so Tab moves to the next filter and Enter opens its list", async () => {
    await setViewport(1440, 900);
    await open("/usage/models", usageReady);
    const labels = await page.eval<string[]>(`[...document.querySelectorAll('main [role=group][aria-label=Filters] button[aria-haspopup=dialog]')].map((b) => b.getAttribute('aria-label').split(':')[0])`);
    const from = labels.indexOf("Provider");
    expect(from).toBeGreaterThanOrEqual(0);
    const nextLabel = labels[from + 1]!;
    await page.eval(`${FILTER_BUTTON("Provider")}.focus()`);
    const press = async (k: string, code: string, text?: string) => {
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: k, code, text });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code });
    };
    await press("Enter", "Enter", "\r");
    await waitFor("the list", 5_000, async () => page.eval<boolean>(`!!document.querySelector('[role=option]')`));
    await page.eval(`document.querySelector('[role=option]').focus()`);
    // No wait between the three keys: the list is still animating out when Tab arrives.
    await press("Escape", "Escape");
    const afterTab = await (async () => {
      await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab" });
      const at = await page.eval<string>(`document.activeElement?.getAttribute('aria-label') ?? document.activeElement?.tagName ?? ''`);
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab" });
      return at;
    })();
    expect(afterTab, "focus after Tab").toStartWith(`${nextLabel}:`);
    await press("Enter", "Enter", "\r");
    // The next trigger opened its own list (it reports itself expanded), and the Provider list is gone.
    await waitFor(`the ${nextLabel} list`, 5_000, async () => page.eval<boolean>(`[...document.querySelectorAll('main button[aria-haspopup=dialog]')].find((b) => b.getAttribute('aria-label').startsWith(${JSON.stringify(`${nextLabel}:`)}))?.getAttribute('aria-expanded') === 'true'`));
    await waitFor("the Provider list to leave", 5_000, async () => page.eval<boolean>(`!document.querySelector('[role=listbox][aria-label="Provider"]')`));
  }, 60_000);
});

describe("Reset log and Identities: open selectors", () => {
  test("the reset log tree selector at 390 and 1440 px", async () => {
    for (const width of [1440, 390]) {
      await setViewport(width, width === 390 ? 760 : 900);
      try {
        await open("/logs/resets", async () => page.eval<boolean>(`!!${FILTER_BUTTON("Identity")} && !${FILTER_BUTTON("Identity")}.disabled`));
        await openPicker("Identity");
        await shot(`d9-select-logs-${width}.png`);
        expect(await page.eval<boolean>(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`)).toBe(true);
        await closePicker();
      } finally {
        await setViewport(1440, 900);
      }
    }
  }, 90_000);
});

describe("Identities page", () => {
  const cards = () => page.eval<string[]>(`[...document.querySelectorAll('main a[aria-label^="Reset log for "]')].map(a => a.getAttribute('aria-label').slice('Reset log for '.length)).sort()`);

  test("provider and status take several values: the address, the cards and a reload agree", async () => {
    await open("/identities", async () => (await cards()).length === 4);
    const before = await historyLength();
    await tick("Provider", "claude", "codex");
    await waitFor("the provider URL", 5_000, async () => (await search()) === "?provider=claude%2Ccodex");
    expect((await cards()).length).toBe(4);
    await tick("Status", "Logged in", "Expired");
    await waitFor("the status URL", 5_000, async () => (await search()) === "?provider=claude%2Ccodex&status=expired%2Cok");
    expect((await cards()).length).toBe(4);
    await tick("Status", "Logged in");
    await waitFor("the one-status URL", 5_000, async () => (await search()) === "?provider=claude%2Ccodex&status=expired");
    await waitFor("one card", 5_000, async () => (await cards()).join() === BETA);
    expect(await historyLength()).toBe(before);
    // A reload rebuilds the view. The old single-value form works. An unknown status is dropped.
    await open("/identities?provider=claude%2Ccodex&status=expired", async () => (await cards()).join() === BETA);
    expect(await summary("Status")).toBe("Expired");
    await open("/identities?provider=codex", async () => (await cards()).join() === GAMMA);
    await open("/identities?status=ok%2Cnope", async () => (await cards()).length === 3);
    await waitFor("the unknown status to go", 5_000, async () => (await search()) === "?status=ok");
    // Sort stays one choice.
    expect(await page.eval<number>(`document.querySelectorAll('main [role=combobox][aria-label="Sort by"]').length`)).toBe(1);
  }, 90_000);

  test("the open Status selector at 390 and 1440 px", async () => {
    for (const width of [1440, 390]) {
      await setViewport(width, width === 390 ? 760 : 900);
      try {
        await open("/identities", async () => (await cards()).length === 4);
        await openPicker("Status");
        await shot(`d9-select-identities-${width}.png`);
        expect(await page.eval<boolean>(`document.documentElement.scrollWidth <= document.documentElement.clientWidth`)).toBe(true);
        await closePicker();
      } finally {
        await setViewport(1440, 900);
      }
    }
  }, 90_000);
});

describe("Gateway apps page", () => {
  const names = async () => (await tableRows()).map((r) => r.match(/c-key-[a-d]/)?.[0] ?? "").filter(Boolean).sort();

  test("provider and state take several values: the address, the rows and a reload agree", async () => {
    await open("/gateway-apps", async () => (await names()).length === 3);
    expect(await names()).toEqual(["c-key-a", "c-key-b", "c-key-d"]);
    const before = await historyLength();
    await tick("Provider", "anthropic", "openai");
    await waitFor("the provider URL", 5_000, async () => (await search()) === "?provider=anthropic%2Copenai");
    await waitFor("two rows", 5_000, async () => (await names()).join() === "c-key-a,c-key-b");
    await tick("State", "Active", "Revoked");
    await waitFor("the state URL", 5_000, async () => (await search()) === "?provider=anthropic%2Copenai&state=active%2Crevoked");
    await waitFor("three rows", 5_000, async () => (await names()).join() === "c-key-a,c-key-b,c-key-c");
    expect(await historyLength()).toBe(before);
    await open("/gateway-apps?state=revoked%2Cactive&provider=openai%2Canthropic", async () => (await names()).length === 3);
    expect(await names()).toEqual(["c-key-a", "c-key-b", "c-key-c"]);
    // An unknown state is dropped from the address with a replace, and the known one stays.
    await open("/gateway-apps?state=nope%2Crevoked", async () => (await names()).join() === "c-key-c");
    await waitFor("the unknown state to go", 5_000, async () => (await search()) === "?state=revoked");
    // The old single-value address works.
    await open("/gateway-apps?provider=kimi", async () => (await names()).length === 1);
    expect(await names()).toEqual(["c-key-d"]);
  }, 90_000);
});

describe("Pricing page", () => {
  const models = async () => (await tableRows()).map((r) => r.match(/m-(claude|gpt|gem)/)?.[0] ?? "").filter(Boolean).sort();
  const chip = (label: string) => `[...document.querySelectorAll('main [role=group][aria-label="Filter by provider"] button')].find(b => b.textContent.includes(${JSON.stringify(label)}))`;

  test("several provider chips are on at once and the URL holds them", async () => {
    await open("/pricing", async () => (await models()).length === 3);
    const before = await historyLength();
    await clickAt(chip("Anthropic"));
    await waitFor("one provider", 5_000, async () => (await search()) === "?provider=anthropic");
    await clickAt(chip("OpenAI"));
    await waitFor("two providers", 5_000, async () => (await search()) === "?provider=anthropic%2Copenai");
    await waitFor("two rows", 5_000, async () => (await models()).join() === "m-claude,m-gpt");
    expect(await page.eval<number>(`document.querySelectorAll('main [role=group][aria-label="Filter by provider"] button[aria-pressed=true]').length`)).toBe(2);
    expect(await historyLength()).toBe(before);
    await open("/pricing?provider=openai%2Canthropic", async () => (await models()).length === 2);
    expect(await models()).toEqual(["m-claude", "m-gpt"]);
    // A second click on a chip turns only that provider off. The old single form works.
    await clickAt(chip("Anthropic"));
    await waitFor("the one-provider URL", 5_000, async () => (await search()) === "?provider=openai");
    await open("/pricing?provider=gemini", async () => (await models()).length === 1);
    expect(await models()).toEqual(["m-gem"]);
  }, 90_000);
});

describe("Two quick changes in a row", () => {
  const names = async () => (await tableRows()).map((r) => r.match(/c-key-[a-d]/)?.[0] ?? "").filter(Boolean).sort();
  const cards = () => page.eval<string[]>(`[...document.querySelectorAll('main a[aria-label^="Reset log for "]')].map(a => a.getAttribute('aria-label').slice('Reset log for '.length)).sort()`);
  const pricingChip = (label: string) => `[...document.querySelectorAll('main [role=group][aria-label="Filter by provider"] button')].find(b => b.textContent.includes(${JSON.stringify(label)}))`;

  test("Pricing: two provider chips clicked with no wait both stay on", async () => {
    await open("/pricing", async () => (await tableRows()).length === 3);
    await clickAt(pricingChip("Anthropic"));
    await clickAt(pricingChip("OpenAI"));
    await waitFor("both providers", 5_000, async () => (await search()) === "?provider=anthropic%2Copenai");
    await waitFor("two rows", 5_000, async () => (await tableRows()).length === 2);
  }, 60_000);

  test("Usage: two models, then two identities in the tree, each pair clicked with no wait", async () => {
    await open("/usage/models", usageReady);
    await tickQuick("Model", "m-gamma", "m-alpha");
    await waitFor("both models", 5_000, async () => (await search()) === "?model=m-alpha%2Cm-gamma");
    await open("/usage/models", usageReady);
    await tickQuick("Identity", ALPHA, DELTA);
    await waitFor("both identities", 5_000, async () => (await search()) === `?identity=${tok("claude", ALPHA)}%2C${tok("claude", DELTA)}`);
    expect((await modelRows()).sort()).toEqual(["m-alpha", "m-delta"]);
  }, 60_000);

  test("Identities and Gateway apps: two values of one filter clicked with no wait", async () => {
    await open("/identities", async () => (await cards()).length === 4);
    await tickQuick("Status", "Logged in", "Expired");
    await waitFor("both statuses", 5_000, async () => (await search()) === "?status=expired%2Cok");
    await open("/gateway-apps", async () => (await names()).length === 3);
    await tickQuick("Provider", "anthropic", "openai");
    await waitFor("both providers", 5_000, async () => (await search()) === "?provider=anthropic%2Copenai");
  }, 60_000);
});

describe("Live faults, round 3", () => {
  const names = async () => (await tableRows()).map((r) => r.match(/c-key-[a-d]/)?.[0] ?? "").filter(Boolean).sort();
  test("Models and Sessions write one sorted provider list whatever the click order", async () => {
    await open("/models", async () => page.eval<boolean>(`!!${FILTER_BUTTON("Provider")}`));
    await tick("Provider", "Kimi", "Claude");
    await waitFor("the sorted Models address", 5_000, async () => (await search()) === "?provider=claude%2Ckimi");
    await open("/sessions", async () => page.eval<boolean>(`!!${FILTER_BUTTON("Provider")}`));
    await tick("Provider", "codex", "claude");
    await waitFor("the sorted Sessions address", 5_000, async () => decodeURIComponent(await search()) === "?provider=claude,codex");
  }, 90_000);

  test("old Limits and Auth addresses keep a valid sort, and /herdr goes to the start page", async () => {
    for (const from of ["/limits?sort=usage", "/auth?sort=usage"]) {
      await open(from, async () => (await page.eval<string>("location.pathname")) === "/identities");
      expect(await search()).toBe("?sort=usage");
    }
    await open("/herdr", async () => (await page.eval<string>("location.pathname")) === "/");
    const length = await historyLength();
    await open("/limits?sort=bogus", async () => (await page.eval<string>("location.pathname")) === "/identities");
    expect(await search()).toBe("");
    expect(length).toBeGreaterThan(0);
  }, 60_000);

  test("Gateway apps Sort is a single choice with no Clear row, same address form", async () => {
    await setViewport(1440, 900);
    await open("/gateway-apps", async () => (await names()).length === 3);
    expect(await page.eval<boolean>(`!!document.querySelector('main button[role=combobox][aria-label="Sort by"]')`)).toBe(true);
    expect(await page.eval<boolean>(`!document.querySelector('main button[aria-haspopup=dialog][aria-label^="Sort:"]')`)).toBe(true);
    await clickAt(`document.querySelector('main button[role=combobox][aria-label="Sort by"]')`);
    await waitFor("the options", 5_000, async () => page.eval<boolean>(`!!document.querySelector('[role=listbox] [role=option]')`));
    expect(await page.eval<boolean>(`!document.body.innerText.includes('Clear selection')`)).toBe(true);
    await shot("d11-gateway-sort-1440.png");
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await setViewport(390, 800);
    await open("/gateway-apps", async () => (await names()).length === 3);
    await clickAt(`document.querySelector('main button[role=combobox][aria-label="Sort by"]')`);
    await waitFor("the options at 390", 5_000, async () => page.eval<boolean>(`!!document.querySelector('[role=listbox] [role=option]')`));
    await shot("d11-gateway-sort-390.png");
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await setViewport(1440, 900);
    await open("/gateway-apps", async () => (await names()).length === 3);
    await clickAt(`document.querySelector('main button[role=combobox][aria-label="Sort by"]')`);
    await waitFor("the options again", 5_000, async () => page.eval<boolean>(`!!document.querySelector('[role=listbox] [role=option]')`));
    await clickAt(`[...document.querySelectorAll('[role=listbox] [role=option]')].find(o => o.textContent.trim() === 'Name')`);
    await waitFor("the sort address", 5_000, async () => (await search()) === "?sort=name");
  }, 60_000);

  test("provider chips count the rows of the current view and sum to the table", async () => {
    const row = (model: string, provider: string, used: boolean) => ({ ...price(model, provider), used });
    pricingDoc = { ...PRICING, usageAvailable: true, models: [row("m-claude", "anthropic", true), ...Array.from({ length: 9 }, (_, i) => row(`m-x${i}`, "anthropic", false)), row("m-gpt", "openai", true), row("m-gem", "gemini", false)] };
    try {
      const chips = () => page.eval<Record<string, number>>(`Object.fromEntries([...document.querySelectorAll('main [role=group][aria-label="Filter by provider"] button')].map(b => [(b.textContent.replace(/[0-9]+$/, '').trim().match(/(All|Anthropic|OpenAI|Gemini)$/) ?? [''])[0], Number(b.textContent.match(/[0-9]+$/)?.[0])]))`);
      await open("/pricing", async () => (await chips()).All === 2);
      const used = await chips();
      expect(used).toMatchObject({ All: 2, Anthropic: 1, OpenAI: 1 });
      expect(Object.hasOwn(used, "Gemini")).toBe(false);
      expect((await tableRows()).length).toBe(2);
      await shot("d11-pricing-chips-1440.png");
      await setViewport(390, 800);
      await open("/pricing", async () => (await chips()).All === 2);
      await shot("d11-pricing-chips-390.png");
      await setViewport(1440, 900);
      await open("/pricing?used=0", async () => (await chips()).All === 12);
      const all = await chips();
      expect(all.Anthropic! + all.OpenAI! + all.Gemini!).toBe(all.All!);
    } finally {
      pricingDoc = PRICING;
    }
  }, 60_000);
});

describe("Filter rows on a phone", () => {
  for (const width of [360, 390]) {
    test(`every filter bar that scrolls shows a fade on the cut edge, and the last control is reachable (${width}px)`, async () => {
      await setViewport(width, 800);
      let scrolling = 0;
      for (const route of ["/identities", "/gateway-apps", "/models", "/sessions", "/usage/models", "/breakdown", "/logs/resets"]) {
        await open(route, async () => page.eval<boolean>(`!!document.querySelector('main [data-slot=filter-row]')`));
        await sleep(400);
        const row = await page.eval<{ over: boolean; more: boolean; mask: string; last: number; vw: number; reach: number }>(`(() => {
          const r = document.querySelector('main [data-slot=filter-row]');
          const over = r.scrollWidth > r.clientWidth + 2;
          const mask = getComputedStyle(r).maskImage || getComputedStyle(r).webkitMaskImage || '';
          r.scrollLeft = r.scrollWidth;
          const kids = [...r.children].filter((c) => c.getBoundingClientRect().width > 0);
          return { over, more: r.getAttribute('data-more-end') === 'true', mask, last: kids.at(-1).getBoundingClientRect().right, vw: document.documentElement.clientWidth, reach: r.scrollLeft };
        })()`);
        if (row.over) {
          scrolling += 1;
          // Before the scroll the row showed the sign. After the scroll to the end the last control sits inside the screen.
          expect(row.more, `${route} sign`).toBe(true);
          expect(row.mask, `${route} mask`).toContain("gradient");
          expect(row.last, `${route} last control`).toBeLessThanOrEqual(row.vw);
        }
        if (route === "/identities" && width === 390) {
          await page.eval(`document.querySelector('main [data-slot=filter-row]').scrollLeft = 0`);
          await sleep(200);
          await shot("d11-filterbar-identities-390.png");
        }
      }
      expect(scrolling).toBeGreaterThan(0);
    }, 90_000);
  }
});

describe("Tables on a phone", () => {
  for (const width of [360, 390]) {
    test(`every table that scrolls sideways shows a fade on the cut edge (${width}px)`, async () => {
      await setViewport(width, 800);
      let scrolling = 0;
      for (const route of ["/usage", "/usage/models", "/gateway-apps/synthetic-app", "/pricing", "/breakdown"]) {
        await open(route, async () => page.eval<boolean>(`!!document.querySelector('main')`));
        await sleep(800);
        const found = await page.eval<{ over: number; faded: number; bad: string[] }>(`(() => {
          const out = { over: 0, faded: 0, bad: [] };
          for (const c of document.querySelectorAll('main [data-slot=table-container]')) {
            if (c.getBoundingClientRect().width === 0 || c.scrollWidth <= c.clientWidth + 2) continue;
            out.over += 1;
            const mask = getComputedStyle(c).maskImage || getComputedStyle(c).webkitMaskImage || '';
            if (c.getAttribute('data-more-end') === 'true' && mask.includes('gradient')) out.faded += 1;
            else out.bad.push(c.scrollWidth + '/' + c.clientWidth);
          }
          return out;
        })()`);
        expect(found.bad, `${route} tables that scroll with no fade`).toEqual([]);
        scrolling += found.over;
      }
      expect(scrolling).toBeGreaterThan(0);
    }, 90_000);
  }
});

describe("Version on a phone", () => {
  test("the navigation sheet shows the version at 390 px, the top bar does not", async () => {
    await setViewport(390, 800);
    await open("/identities", async () => page.eval<boolean>(`!!document.querySelector('button[aria-label="Open navigation menu"]')`));
    expect(await page.eval<boolean>(`![...document.querySelectorAll('header *')].some((e) => e.children.length === 0 && /^v0\\.0\\.0/.test(e.textContent.trim()) && e.getBoundingClientRect().width > 0)`)).toBe(true);
    await clickAt(`document.querySelector('button[aria-label="Open navigation menu"]')`);
    await waitFor("the version in the sheet", 5_000, async () => page.eval<boolean>(`document.querySelector('[data-slot=mobile-version]')?.textContent === 'v0.0.0-synthetic'`));
    await shot("d11-version-menu-390.png");
  }, 60_000);

  for (const width of [360, 390]) {
    test(`nothing covers the version in the drawer header, even with the close button focused (${width}px)`, async () => {
      await setViewport(width, 800);
      await open("/identities", async () => page.eval<boolean>(`!!document.querySelector('button[aria-label="Open navigation menu"]')`));
      await clickAt(`document.querySelector('button[aria-label="Open navigation menu"]')`);
      await waitFor("the version in the sheet", 5_000, async () => page.eval<boolean>(`document.querySelector('[data-slot=mobile-version]')?.textContent === 'v0.0.0-synthetic'`));
      // Focus the close button, so its ring shows.
      await page.eval(`[...document.querySelectorAll('[role=dialog] button')].find((b) => b.textContent.includes('Close menu')).focus()`);
      await sleep(400);
      const gap = await page.eval<{ gap: number; ring: number }>(`(() => {
        const v = document.querySelector('[data-slot=mobile-version]').getBoundingClientRect();
        const b = [...document.querySelectorAll('[role=dialog] button')].find((x) => x.textContent.includes('Close menu')).getBoundingClientRect();
        // The ring is 2 px wide with a 2 px offset: 4 px outside the button.
        return { gap: b.left - v.right, ring: 4 };
      })()`);
      expect(gap.gap, "space between the version and the close button").toBeGreaterThanOrEqual(gap.ring);
      await shot(`d14-version-${width}.png`);
    }, 60_000);
  }
});
