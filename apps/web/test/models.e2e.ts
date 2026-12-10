// End-to-end: the Models page (model list check) in the built WebUI, driven in real Chromium over CDP.
//
// Not picked up by plain `bun test` (the file name has no .test. part). Run from the repo root with:
//   (cd apps/web && pnpm install --frozen-lockfile && pnpm build) && bun test ./apps/web/test/models.e2e.ts
// Env: AIS_E2E_CHROMIUM (binary), AIS_E2E_EVIDENCE (dir for screenshots), AIS_WEB_E2E_SCRATCH (run folder).
//
// No daemon runs here. A small static server serves apps/web/dist with the single-page fallback and answers /api/models
// with synthetic data. The page must list every identity and pool with its mismatch count, open one as a path segment,
// show the stage of each list, write filters to the URL with history replace, and rebuild the view from a URL alone.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { Cdp, type Session } from "../../chrome-extension/test/e2e/cdp.ts";
import type { ModelsCheckApp, ModelsCheckEntry, ModelsIndexResponse, ModelsList, ModelsStage } from "../src/types/api.ts";

const repoRoot = join(import.meta.dir, "../../..");
const distDir = process.env.AIS_WEB_DIST ?? join(repoRoot, "apps/web/dist");
const chromium = process.env.AIS_E2E_CHROMIUM
  ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/local/bin/chromium"].find(p => existsSync(p));
const evidence = process.env.AIS_E2E_EVIDENCE;
const scratchRoot = process.env.AIS_WEB_E2E_SCRATCH ?? join(repoRoot, "apps/web/node_modules/.cache/ais-web-e2e");

const ok = (stage: ModelsStage["stage"], detail: string, extra: Partial<ModelsStage> = {}): ModelsStage => ({ stage, ok: true, detail, ...extra });
const bad = (stage: ModelsStage["stage"], detail: string, extra: Partial<ModelsStage> = {}): ModelsStage => ({ stage, ok: false, detail, ...extra });
const list = (models: string[], stages: ModelsStage[]): ModelsList => ({ ok: stages.every((s) => s.ok), models, stages });
const good = (models: string[]): ModelsList => list(models, [ok("credential", "login found"), ok("upstream", "the provider answered", { status: 200 }), ok("parse", `${models.length} entries, 0 hidden, 0 without a name`, { count: models.length })]);
const served = (models: string[]): ModelsList => list(models, [ok("credential", "login found"), ok("upstream", "the provider answered", { status: 200 }), ok("parse", "ok", { count: models.length }), ok("route", "the app answers with a model list", { status: 200, count: models.length })]);
const app = (name: string, l: ModelsList, over: Partial<ModelsCheckApp> = {}): ModelsCheckApp => ({ app: name, style: "openai", state: "active", target: "pin", list: l, verdict: "match", missing: [], extra: [], ...over });

const KIMI_UP = ["kimi-code", "kimi-thinking"];
const ZAI_UP = ["glm-5.3", "glm-5.3-flash", "glm-5-turbo", "glm-4.7"];
const OC_UP = ["go-model-a", "go-model-b"];

const ENTRIES: ModelsCheckEntry[] = [
  {
    id: "pool.kimi", provider: "kimi", kind: "pool", name: "pool", members: ["member-a", "member-b"], mismatches: 1,
    upstream: list(KIMI_UP, [ok("credential", "member-a: login found"), ok("upstream", "member-a: the provider answered", { status: 200 }), ok("parse", "member-a: 2 entries, 0 hidden, 0 without a name", { count: 2 }), ok("union", "2 of 2 members gave a list", { count: 2 })]),
    apps: [app("t3-kimi-pool-acp", list(["default"], [ok("union", "2 of 2 members gave a list", { count: 1 }), ok("route", "the app answers with a model list", { status: 200, count: 1 })]), { target: "pool", verdict: "diff", missing: KIMI_UP, extra: ["default"] })],
  },
  {
    id: "zai.synthetic-a", provider: "zai", kind: "identity", name: "synthetic-a", fingerprint: "0123456789ab", mismatches: 1,
    upstream: good(ZAI_UP),
    apps: [
      app("t3-zai-synthetic-acp", served(ZAI_UP)),
      app("t3-zai-synthetic-claude", list([], [ok("credential", "login found"), bad("route", "forbidden for this route", { status: 403, errorClass: "forbidden" })]), { style: "anthropic", verdict: "app_error" }),
    ],
  },
  {
    id: "opencode.synthetic-b", provider: "opencode", kind: "identity", name: "synthetic-b", fingerprint: "ba9876543210", mismatches: 1,
    upstream: good(OC_UP),
    apps: [app("t3-opencode-synthetic", list([], [ok("credential", "login found"), bad("route", "access denied", { status: 403, errorClass: "forbidden" })]), { verdict: "app_error" })],
  },
  {
    id: "claude.synthetic-c", provider: "claude", kind: "identity", name: "synthetic-c", mismatches: 1,
    upstream: list([], [bad("credential", "no usable login (login-dead)", { errorClass: "credential" })]),
    apps: [app("claude-synthetic-c", list([], [bad("credential", "no usable login (login-dead)", { errorClass: "credential" })]), { style: "anthropic", verdict: "app_error" })],
  },
  { id: "codex.synthetic-d", provider: "codex", kind: "identity", name: "synthetic-d", fingerprint: "00ff00ff00ff", mismatches: 0, upstream: good(["codex-a", "codex-b"]), apps: [app("codex-synthetic-d", served(["codex-a", "codex-b"]))] },
];

const indexOf = (): ModelsIndexResponse => ({
  configured: true,
  generatedAt: new Date().toISOString(),
  rows: ENTRIES.map((e) => ({
    id: e.id, provider: e.provider, kind: e.kind, name: e.name, ...(e.members ? { members: e.members } : {}),
    upstreamOk: e.upstream.ok, upstreamCount: e.upstream.models.length, ...(e.upstream.stages.find((s) => !s.ok) ? { upstreamFailedStage: e.upstream.stages.find((s) => !s.ok)!.stage } : {}),
    apps: e.apps.length, mismatches: e.mismatches,
  })),
});

const requests: string[] = [];
/** While true, GET /api/models answers 500, to show a first load that fails. */
let failIndex = false;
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
  if (url.pathname === "/api/models") {
    requests.push(url.pathname);
    return failIndex ? json({ error: "gateway admin unreachable" }, 502) : json(indexOf());
  }
  const detail = /^\/api\/models\/([^/]+)$/.exec(url.pathname);
  if (detail) {
    requests.push(url.pathname);
    const entry = ENTRIES.find((e) => e.id === decodeURIComponent(detail[1]!));
    return entry ? json({ configured: true, generatedAt: new Date().toISOString(), entry }) : json({ error: "no such identity or pool" }, 404);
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
    await sleep(100);
  }
}

const search = () => page.eval<string>("location.search");
const pathname = () => page.eval<string>("location.pathname");
const historyLength = () => page.eval<number>("history.length");
const mainText = () => page.eval<string>("document.querySelector('main').innerText");
const tableRows = () => page.eval<string[]>(`[...document.querySelectorAll('main tbody tr')].filter(r => !r.closest('[data-slot=data-table-skeleton]')).map(r => r.innerText.replace(/\\s+/g, ' ').trim())`);
const appCards = () => page.eval<string[]>(`[...document.querySelectorAll('main [data-app]')].map(c => c.getAttribute('data-app'))`);

/** The console saves page filters in localStorage. One browser profile serves every test of this file, so each navigation starts with an empty store. */
async function freshStorage(): Promise<void> {
  await page.send("Storage.clearDataForOrigin", { origin: base, storageTypes: "local_storage" });
}

async function open(path: string, ready: () => Promise<unknown>): Promise<void> {
  requests.length = 0;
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

/** Toggle one option of a multi-select filter, then close its list with Escape. */
async function choose(label: string, option: string): Promise<void> {
  await clickAt(`[...document.querySelectorAll('main button[aria-haspopup=dialog]')].find(b => b.getAttribute('aria-label').startsWith(${JSON.stringify(`${label}:`)}))`);
  await waitFor(`the ${label} list`, 5_000, async () => page.eval<boolean>(`!!document.querySelector('[role=option]')`));
  await clickAt(`[...document.querySelectorAll('[role=option]')].find(o => o.textContent.trim() === ${JSON.stringify(option)})`);
  await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await waitFor(`the ${label} list to close`, 5_000, async () => page.eval<boolean>(`!document.querySelector('[role=option]')`));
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
  runDir = await mkdtemp(join(scratchRoot, "ais-web-models-e2e-"));
  shortTmp = await mkdtemp(join(existsSync("/dev/shm") ? "/dev/shm" : scratchRoot, "ais-md-"));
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
  await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
}, 120_000);

afterAll(async () => {
  try { cdp?.close(); } catch { /* gone */ }
  if (chrome) { chrome.kill(); await chrome.exited; }
  if (server) await server.stop(true);
  if (shortTmp) await rm(shortTmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
  if (runDir) await rm(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}, 60_000);

describe("Models page", () => {
  test("the index lists every identity and pool with its provider list and mismatch count", async () => {
    await open("/models", async () => (await tableRows()).length === 5);
    const rows = await tableRows();
    expect(rows.find((r) => r.includes("kimi pool"))).toContain("2 models");
    expect(rows.find((r) => r.includes("synthetic-c"))).toContain("No usable login");
    expect(rows.find((r) => r.includes("synthetic-d"))).toMatch(/2 models\s+1\s+0$/);
    await shot("r2-models-1-index.png");
  }, 60_000);

  test("a provider filter and only-mismatches write the URL with history replace and the URL alone rebuilds them", async () => {
    await open("/models", async () => (await tableRows()).length === 5);
    const before = await historyLength();
    await choose("Provider", "Z.AI");
    await waitFor("the provider URL", 5_000, async () => (await search()) === "?provider=zai");
    await waitFor("one row", 5_000, async () => (await tableRows()).length === 1);
    await clickAt(`[...document.querySelectorAll('main label')].find(l => l.textContent.includes('Only mismatches')).querySelector('input')`);
    await waitFor("the diff URL", 5_000, async () => (await search()) === "?diff=1&provider=zai");
    expect(await historyLength()).toBe(before);
    await open("/models?diff=1", async () => (await tableRows()).length === 4);
    expect((await tableRows()).join(" ")).not.toContain("synthetic-d");
    await open("/models?provider=nope&diff=yes", async () => (await tableRows()).length === 5);
  }, 60_000);

  test("an identity opens as a path segment and shows each stage, the provider list and the gateway list", async () => {
    await open("/models", async () => (await tableRows()).length === 5);
    await clickAt(`[...document.querySelectorAll('main tbody a')].find(a => a.textContent.trim() === 'synthetic-a')`);
    await waitFor("the detail path", 5_000, async () => (await pathname()) === "/models/zai.synthetic-a");
    await waitFor("the app cards", 10_000, async () => (await appCards()).length === 2);
    const text = await mainText();
    for (const part of ["Login fingerprint 0123456789ab", "glm-5.3-flash", "t3-zai-synthetic-claude", "App error", "403", "forbidden", "Provider request", "Models parsed"]) expect(text, part).toContain(part);
    expect(text).not.toContain("glm-5.4");
    await shot("r2-models-2-detail-zai.png");
  }, 60_000);

  test("a pool diff shows the models missing from the gateway and the extra ones, and the app filter lives in the URL", async () => {
    await open("/models/pool.kimi", async () => (await appCards()).length === 1);
    const card = await page.eval<string>(`document.querySelector('main [data-app=t3-kimi-pool-acp]').innerText`);
    expect(card).toContain("Differs");
    // The column titles are upper case on screen (CSS), so compare without case.
    expect(card.toLowerCase()).toContain("missing from gateway (2)");
    expect(card.toLowerCase()).toContain("extra on gateway");
    expect(card).toContain("kimi-code");
    expect(card).toContain("default");
    await shot("r2-models-3-detail-kimi-pool.png");
    await open("/models/zai.synthetic-a?diff=1&app=t3-zai-synthetic-claude", async () => (await appCards()).length === 1);
    expect(await appCards()).toEqual(["t3-zai-synthetic-claude"]);
    await open("/models/zai.synthetic-a?diff=1", async () => (await appCards()).length === 1);
    await choose("App", "t3-zai-synthetic-claude");
    await waitFor("the app in the URL", 5_000, async () => (await search()) === "?app=t3-zai-synthetic-claude&diff=1");
    await choose("App", "t3-zai-synthetic-claude");
    await waitFor("the URL to drop app", 5_000, async () => (await search()) === "?diff=1");
    await open("/models/opencode.synthetic-b", async () => (await appCards()).length === 1);
    const card403 = await page.eval<string>(`document.querySelector('main [data-app]').innerText`);
    expect(card403).toContain("403");
    // The gateway list is unknown, not empty: both columns say so, and neither shows a count of 0 or "None".
    expect(card403.match(/Not available: app route failed \(403\)/g)).toHaveLength(2);
    expect(card403.toLowerCase()).toContain("gateway (unknown)");
    expect(card403.toLowerCase()).toContain("missing from gateway (unknown)");
    expect(card403).not.toContain("None");
    expect(card403).not.toContain("(0)");
    await shot("r2-models-4-detail-opencode-403-unknown.png");
  }, 60_000);

  test("the index and the details fit a phone screen without sideways scroll of the page", async () => {
    const overflow = () => page.eval<number>("document.documentElement.scrollWidth - document.documentElement.clientWidth");
    try {
      for (const width of [360, 390]) {
        await page.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor: 1, mobile: true });
        await open("/models", async () => (await tableRows()).length === 5);
        expect(await overflow(), `index at ${width}`).toBeLessThanOrEqual(0);
        for (const id of ["zai.synthetic-a", "opencode.synthetic-b", "pool.kimi"]) {
          await open(`/models/${id}`, async () => (await appCards()).length >= 1);
          expect(await overflow(), `${id} at ${width}`).toBeLessThanOrEqual(0);
        }
        if (width === 360) {
          await open("/models/opencode.synthetic-b", async () => (await appCards()).length === 1);
          await shot("r2-models-6-detail-opencode-403-360px.png");
        }
      }
    } finally {
      await page.send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    }
  }, 120_000);

  test("a first load that fails shows the error and not the empty state", async () => {
    failIndex = true;
    try {
      await open("/models", async () => (await mainText()).includes("gateway admin unreachable"));
      const text = await mainText();
      expect(text).not.toContain("The gateway lists no identity or pool");
      expect(text).not.toContain("Nothing to show");
      await shot("r2-models-5-index-failed-load.png");
    } finally {
      failIndex = false;
    }
  }, 90_000);

  test("an unknown entry shows the error and the page still has its way back", async () => {
    await open("/models/zai.nobody", async () => (await mainText()).includes("no such identity or pool"));
    expect(await mainText()).toContain("All identities and pools");
  }, 60_000);
});
