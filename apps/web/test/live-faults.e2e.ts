// End-to-end: the built WebUI served by a real console daemon, driven in real Chromium over CDP.
// Live faults of the console: a pool link opens the Pools view, the member cards of a pool panel keep a readable width,
// the Identities page has no empty band under the filters, and a key shows a true expiry.
// Not picked up by plain `bun test` (no .test. part). Run from the repo root after `cd apps/web && bun run build`:
//   bun test ./apps/web/test/live-faults.e2e.ts
// Env: AIS_E2E_CHROMIUM (binary), AIS_E2E_SHOTS (dir for screenshots), AIS_WEB_E2E_SCRATCH (short temp dir).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Cdp, type Session } from "../../chrome-extension/test/e2e/cdp.ts";

const repoRoot = join(import.meta.dir, "../../..");
const distDir = process.env.AIS_WEB_DIST ?? join(repoRoot, "apps/web/dist");
const chromium = process.env.AIS_E2E_CHROMIUM
  ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/local/bin/chromium"].find((p) => existsSync(p));
const shots = process.env.AIS_E2E_SHOTS;
const scratchRoot = process.env.AIS_WEB_E2E_SCRATCH ?? tmpdir();

const POOL = "SYNTHETIC_FIXTURE-pool";
const MEMBERS = ["SYNTHETIC_FIXTURE-source-account", "SYNTHETIC_FIXTURE-second-account-with-a-long-name", "SYNTHETIC_FIXTURE-third", "SYNTHETIC_FIXTURE-fourth-account"];
const RESET_AT = Date.now() + 2 * 86_400_000;
// A Codex pool whose accounts hold no credit, and a Claude account with no grant and no overage: none of them may show a reset line.
const CODEX_POOL = "SYNTHETIC_FIXTURE-codex-pool";
const CODEX_MEMBERS = ["SYNTHETIC_FIXTURE-codex-one", "SYNTHETIC_FIXTURE-codex-two"];
const LIMITS = {
  cached: false,
  fetchedAt: new Date().toISOString(),
  results: MEMBERS.map((name, i) => ({
    toolName: "claude", provider: "anthropic", identity: { name, label: "Synthetic identity", configDir: "synthetic" }, status: "live", plan: "Go",
    windows: [
      { label: "week (all)", category: "week", usedPercent: 40 + i * 10, resetsAtMs: RESET_AT },
      { label: "week (Fable)", category: "week", usedPercent: 20 + i * 10, resetsAtMs: RESET_AT },
    ],
    overage: { active: false, label: "subscription only", spentUsd: 0 },
    manualReset: { availableCount: 0, grants: [], cooldownUntil: new Date(Date.now() - 3_600_000).toISOString() },
  })).concat(CODEX_MEMBERS.map((name, i) => ({
    toolName: "codex", provider: "openai", identity: { name, label: "Synthetic identity", configDir: "synthetic" }, status: "live", plan: "Go",
    windows: [{ label: "week", category: "week", usedPercent: 30 + i * 10, resetsAtMs: RESET_AT }],
    extraUsage: { enabled: false, available: false, label: "no credits" },
    manualReset: { availableCount: 0 },
  }))),
};
const POOLS = {
  todayKey: "2026-11-25",
  weekStartKey: "2026-11-19",
  pools: [
    { tool: "claude", name: POOL, active: MEMBERS[0], members: MEMBERS.map((name) => ({ name, allowed: true })) },
    { tool: "codex", name: CODEX_POOL, active: CODEX_MEMBERS[0], members: CODEX_MEMBERS.map((name) => ({ name, allowed: true })) },
  ],
  gateway: { today: { configured: false, rows: [] }, week: { configured: false, rows: [] } },
};
const HOUR = 3_600_000;
const APPS = {
  configured: true,
  defaultReservePercent: 100,
  consumers: [{ name: "synthetic", keys: ["synthetic-app"], providers: ["claude"], usage1d: 1, usage7d: 2 }],
  apps: [{
    name: "synthetic-app", owner: "team", namespace: "ns", provider: "claude", style: "x", target: { kind: "pool" }, pool: POOL,
    effectiveReservePercent: 100, state: "active", consumer: "synthetic", defaultConsumer: "synthetic", usage1d: 1, usage7d: 2,
    tokens: [
      // Created six days ago and live: it expires in two hours, never "just now".
      { prefix: "SYNTH-live", createdAt: new Date(Date.now() - 144 * HOUR).toISOString(), expiresAt: new Date(Date.now() + 2.5 * HOUR).toISOString() },
      { prefix: "SYNTH-old", createdAt: new Date(Date.now() - 144 * HOUR).toISOString(), expiresAt: new Date(Date.now() - 3 * HOUR).toISOString() },
      { prefix: "SYNTH-none", createdAt: new Date(Date.now() - 144 * HOUR).toISOString() },
    ],
  }],
};
const ANSWERS: Record<string, unknown> = { "/api/limits": LIMITS, "/api/pools/usage": POOLS, "/api/gateway/apps": APPS };

/** Runs in the page before each document: it answers the routes above with synthetic data. */
function stub(answers: Record<string, unknown>): void {
  const real = window.fetch.bind(window);
  const fake = (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(raw, location.href);
    if (u.origin === location.origin && Object.hasOwn(answers, u.pathname)) {
      return Promise.resolve(new Response(JSON.stringify(answers[u.pathname]), { status: 200, headers: { "content-type": "application/json" } }));
    }
    if (u.origin === location.origin && u.pathname === "/api/events") {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("event: ready\ndata: {}\n\n"));
          init?.signal?.addEventListener("abort", () => { try { controller.close(); } catch { /* closed */ } }, { once: true });
        },
      });
      return Promise.resolve(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
    }
    return real(input, init);
  };
  window.fetch = Object.assign(fake, { preconnect: window.fetch.preconnect });
}

let runDir = "";
let daemon: ReturnType<typeof Bun.spawn> | undefined;
let chrome: ReturnType<typeof Bun.spawn> | undefined;
let cdp: Cdp | undefined;
let page: Session;
let base = "";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(what: string, ms: number, fn: () => Promise<T | undefined | false>): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn().catch(() => undefined);
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(250);
  }
}
async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = s.port as number;
  await s.stop(true);
  return port;
}
const setViewport = (width: number, height: number) => page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
async function open(route: string, ready: string): Promise<void> {
  await page.send("Page.navigate", { url: `${base}${route}` });
  await waitFor(`${route} to render`, 20_000, () => page.eval<boolean>(ready)).catch(async (e) => {
    throw new Error(`${e.message}: ${(await page.eval<string>("document.querySelector('main')?.innerText ?? '(no main)'")).slice(0, 900)}`);
  });
  await sleep(300);
}
async function shot(name: string): Promise<void> {
  if (!shots) return;
  await mkdir(shots, { recursive: true });
  await writeFile(join(shots, name), await page.screenshot());
}
const path = () => page.eval<string>("location.pathname + location.search");

beforeAll(async () => {
  if (!chromium) throw new Error("no Chromium found; set AIS_E2E_CHROMIUM");
  if (!existsSync(join(distDir, "index.html"))) throw new Error(`apps/web is not built (${distDir}/index.html missing)`);
  await mkdir(scratchRoot, { recursive: true });
  runDir = await mkdtemp(join(scratchRoot, "ais-lf-"));
  const home = join(runDir, "home");
  await mkdir(home, { recursive: true });
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  daemon = Bun.spawn(["bun", join(repoRoot, "src/ais.ts"), "web", "--serve-internal", `--port=${port}`], {
    cwd: home,
    stdout: "ignore",
    stderr: Bun.file(join(runDir, "daemon.log")),
    env: {
      ...process.env, AIS_LLAMA_BIN: "", HOME: home, AIS_WEB_STATE_DIR: join(runDir, "state"), AIS_WEB_DIST: distDir,
      AIS_SECRETS_FILE: join(home, ".secrets"), AIS_GATEWAY_ADMIN_URL: "", AIS_GATEWAY_ADMIN_TOKEN: "", AIS_SPEND_GUARD: "0", AIS_HERDR_BRIDGE: "0", AIS_AUTH_REFRESH_INTERVAL_MS: "0",
    },
  });
  await waitFor("console daemon", 60_000, async () => (await fetch(`${base}/api/status`)).ok);
  chrome = Bun.spawn([
    chromium, "--headless=new", "--no-sandbox", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    `--user-data-dir=${join(runDir, "profile")}`, "--remote-debugging-port=0", "about:blank",
  ], { stdout: "ignore", stderr: Bun.file(join(runDir, "chromium.log")) });
  const wsUrl = await waitFor("DevToolsActivePort", 45_000, async () => {
    const f = Bun.file(join(runDir, "profile", "DevToolsActivePort"));
    if (!(await f.exists())) return undefined;
    const [p, wsPath] = (await f.text()).trim().split("\n");
    return p && wsPath ? `ws://127.0.0.1:${p}${wsPath}` : undefined;
  });
  cdp = await Cdp.connect(wsUrl);
  const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string }[] }>("Target.getTargets");
  const tab = targetInfos.find((t) => t.type === "page");
  if (!tab) throw new Error("no page target");
  page = await cdp.attach(tab.targetId);
  await page.send("Page.enable");
  await page.send("Runtime.enable");
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${stub.toString()})(${JSON.stringify(ANSWERS)});` });
}, 150_000);

afterAll(async () => {
  try { cdp?.close(); } catch { /* gone */ }
  if (chrome) { chrome.kill(); await chrome.exited; }
  if (daemon) { daemon.kill(); await daemon.exited; }
  if (runDir) await rm(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}, 60_000);

const MAIN_READY = "(() => { const m = document.querySelector('main'); return !!m && m.innerText.trim().length > 0 && !m.querySelector('[data-slot=skeleton], .animate-pulse'); })()";
const POOL_PATH = `/identities/pools/claude/${POOL}`;
const CHECKED_VIEW = "(document.querySelector('[role=radiogroup][aria-label=View] [role=radio][aria-checked=true]')?.textContent ?? '').trim()";

describe("pool link and pool panel", () => {
  for (const width of [390, 1440]) {
    test(`a pool link from a Gateway app opens the Pools view, and Back returns to the app (${width}px)`, async () => {
      await setViewport(width, 900);
      await open("/gateway-apps/synthetic", "document.body.innerText.includes('synthetic') && !!document.querySelector('a[href*=\"/identities/pools/\"]')");
      await shot(`d9-1-gateway-${width}.png`);
      await page.eval(`document.querySelector('a[href*="/identities/pools/"]').click()`);
      await waitFor("the pool detail", 15_000, () => page.eval<boolean>("!!document.querySelector('[data-slot=pool-detail]')"));
      await sleep(300);
      expect(await page.eval<string>("location.pathname")).toBe(POOL_PATH);
      // On a phone the detail is a page of its own, so the view switch is not there. A wide screen shows it behind the panel.
      if (width >= 768) expect(await page.eval<string>(CHECKED_VIEW)).toBe("Pools");
      await shot(`d9-1-poollink-${width}.png`);
      // A direct load of the same address shows the same.
      await open(POOL_PATH, "!!document.querySelector('[data-slot=pool-detail]')");
      if (width >= 768) expect(await page.eval<string>(CHECKED_VIEW)).toBe("Pools");
    }, 60_000);
  }

  test("closing the panel leaves the Pools list, and Back goes to the Gateway app", async () => {
    await setViewport(1440, 900);
    await open("/gateway-apps/synthetic", "!!document.querySelector('a[href*=\"/identities/pools/\"]')");
    await page.eval(`document.querySelector('a[href*="/identities/pools/"]').click()`);
    await waitFor("the pool detail", 15_000, () => page.eval<boolean>("!!document.querySelector('[data-slot=pool-detail]')"));
    await page.eval(`[...document.querySelectorAll('[data-slot=sheet-content] button')].find((b) => b.textContent.includes('Close details')).click()`);
    await waitFor("the list", 5_000, () => page.eval<boolean>("!document.querySelector('[data-slot=pool-detail]')"));
    expect(await path()).toBe("/identities?view=pools");
    expect(await page.eval<string>(CHECKED_VIEW)).toBe("Pools");
    await page.eval("history.back()");
    await waitFor("the Gateway app", 10_000, async () => (await page.eval<string>("location.pathname")) === "/gateway-apps/synthetic");
  }, 60_000);

  for (const width of [390, 768, 1440]) {
    test(`member cards keep a readable width, the name never sits under the icons (${width}px)`, async () => {
      await setViewport(width, 900);
      await open(POOL_PATH, "!!document.querySelector('[data-slot=pool-detail] [data-slot=pool-member-grid] [data-key]')");
      const report = await page.eval<{ cards: number; minWidth: number; problems: string[] }>(`(() => {
        const grid = document.querySelector('[data-slot=pool-member-grid]');
        const cards = [...grid.children];
        const problems = [];
        let minWidth = Infinity;
        for (const card of cards) {
          const box = card.getBoundingClientRect();
          minWidth = Math.min(minWidth, box.width);
          const name = card.querySelector('a[href^="/identities/"][title]');
          const buttons = [...card.querySelectorAll('a[aria-label^="Reset log"], button')].slice(0, 3);
          const nameBox = name.getBoundingClientRect();
          for (const b of buttons) {
            const r = b.getBoundingClientRect();
            const { left: bl, right: br, top: bt, bottom: bb, width: bw } = r;
            const { left: nl, right: nr, top: nt, bottom: nb } = nameBox;
            const overlaps = bw > 0 && nr > bl + 1 && nl < br && nt < bb && nb > bt;
            if (overlaps) problems.push('name under a button');
          }
          if (name.getAttribute('title') !== name.textContent.trim()) problems.push('no title: ' + name.outerHTML.slice(0, 160));
          if (name.scrollHeight > name.clientHeight + 2) problems.push('name wraps');
          for (const label of card.querySelectorAll('.truncate')) if (label.textContent.trim().length <= 2) problems.push('label cut to ' + label.textContent);
        }
        return { cards: cards.length, minWidth, problems };
      })()`);
      expect(report.cards).toBe(MEMBERS.length);
      expect(report.problems).toEqual([]);
      // Never narrower than about 280 px, except a container that is narrower itself (a phone minus its margins).
      expect(report.minWidth).toBeGreaterThanOrEqual(Math.min(280, width - 48));
      await shot(`d9-2-${width}.png`);
    }, 60_000);
  }
});

describe("Identities page", () => {
  for (const width of [390, 1440]) {
    test(`no empty band under the filters and one tidy filter row when there is room (${width}px)`, async () => {
      await setViewport(width, 900);
      await open("/identities", "!!document.querySelector('main [data-key]')");
      const gap = await page.eval<{ emptyNext: boolean; gap: number; rowHeight: number; controls: number[]; statusRight: number; groupRight: number }>(`(() => {
        const bar = document.querySelector('[role=group][aria-label=Filters]');
        const next = bar.nextElementSibling;
        const controls = [...bar.querySelectorAll('input, button[role=combobox]')].map((c) => Math.round(c.getBoundingClientRect().top));
        const status = bar.lastElementChild.getBoundingClientRect();
        return { emptyNext: next.textContent.trim() === '' && !next.querySelector('[data-key]'), gap: next.getBoundingClientRect().top - bar.getBoundingClientRect().bottom, rowHeight: bar.getBoundingClientRect().height, controls, statusRight: status.right, groupRight: bar.getBoundingClientRect().right };
      })()`);
      // The page spacing is 20 px. A reserved empty line added about 50 px on top of it.
      expect(gap.emptyNext).toBe(false);
      expect(gap.gap).toBeLessThan(36);
      if (width >= 1024) {
        // One row: every control starts at the same height, and the bar is not taller than a control.
        expect(new Set(gap.controls).size).toBe(1);
        expect(gap.rowHeight).toBeLessThan(48);
        expect(gap.statusRight).toBeGreaterThan(gap.groupRight - 8);
      }
      await shot(`d9-3-${width}.png`);
    }, 60_000);
  }
});

// Owner rule (2 Dec 2026): no reset, credit, claim, cooldown or overage line for a type that the pool or account does not have.
const NO_ZERO_LINE = [
  /credits?: none/i, /none left/i, /no credits/i, /out of extra usage/i, /subscription only/i, /overage:/i, /reset credits? \(0\)/i,
  /not supported/i, /last (claim|automatic reset)/i, /cooling down/i, /\bnever\b/i, /used up/i, /0 left/i,
];
describe("zero reset lines", () => {
  const views = [`/identities?view=provider`, `/identities?view=identity`, `/identities?view=pools`, `/identities?view=pools&provider=codex`];
  for (const width of [390, 1440]) {
    for (const route of views) {
      test(`${route} shows no zero reset line (${width}px)`, async () => {
        await setViewport(width, 900);
        await open(route, route.includes("pools") ? `document.querySelector('main').innerText.includes('${CODEX_POOL}')` : MAIN_READY + " && !!document.querySelector('main [data-key]')");
        await sleep(500);
        const text = await page.eval<string>("document.querySelector('main').innerText");
        for (const re of NO_ZERO_LINE) expect(text, `${route} ${re}`).not.toMatch(re);
        // A real limit window keeps its own countdown.
        expect(text).toMatch(/\bin \d+[dhm]/);
        if (route.endsWith("pools")) await shot(`d11-pools-no-credit-line-${width}.png`);
      }, 60_000);
    }
    test(`the pool panel and an account detail show no zero reset line (${width}px)`, async () => {
      await setViewport(width, 900);
      for (const route of [`/identities/pools/codex/${CODEX_POOL}`, `/identities/pools/claude/${POOL}`, `/identities/codex/${CODEX_MEMBERS[0]}`, `/identities/claude/${MEMBERS[0]}`]) {
        await open(route, "!!document.querySelector('[data-slot=pool-detail], [data-slot=sheet-content], main [data-key]')");
        await sleep(600);
        const text = await page.eval<string>("document.body.innerText");
        for (const re of NO_ZERO_LINE) expect(text, `${route} ${re}`).not.toMatch(re);
      }
    }, 90_000);
  }
});

describe("Gateway app keys", () => {
  test("a live key reads expires in, a past one expired, no expiry shows nothing", async () => {
    await setViewport(1440, 900);
    await open("/gateway-apps/synthetic", "document.body.innerText.includes('SYNTH-live')");
    const rows = await page.eval<string[]>(`[...document.querySelectorAll('li')].filter((li) => li.textContent.includes('SYNTH-')).map((li) => li.textContent.trim())`);
    const live = rows.find((r) => r.includes("SYNTH-live"))!;
    const old = rows.find((r) => r.includes("SYNTH-old"))!;
    const none = rows.find((r) => r.includes("SYNTH-none"))!;
    expect(live).toContain("expires in 2h");
    expect(live).not.toContain("just now");
    expect(old).toContain("expired 3h ago");
    expect(none).not.toContain("expire");
  }, 60_000);
});
