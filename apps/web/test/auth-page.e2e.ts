// End-to-end: the login and renewal part of the Identities page (it replaced the Auth page) in the built WebUI, served by a
// real console daemon and driven in real Chromium over CDP.
//
// Not picked up by plain `bun test` (the file name has no .test. part). Run from the repo root with:
//   (cd apps/web && pnpm install --frozen-lockfile && pnpm build) && bun run test:e2e:web
// Env: AIS_E2E_CHROMIUM (binary), AIS_E2E_EVIDENCE (dir for screenshots).
//
// The auth and renewal answers are synthetic. The page must show ONE card per identity and tool (no second list), keep its
// filter, sort and view in the URL (history replace), stay inside the page width at 360 px, keep every card line full with
// nothing spilling into a neighbour cell at every width from a phone to a wide screen, keep a tool that only the renewal
// report knows while that report is slow, be reachable by keyboard, and open from the old /auth and /limits addresses.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Cdp, type Session } from "../../chrome-extension/test/e2e/cdp.ts";
import type { AuthRefreshResponse, AuthResponse, RenewalRow } from "../src/types/api.ts";

const repoRoot = join(import.meta.dir, "../../..");
const distDir = process.env.AIS_WEB_DIST ?? join(repoRoot, "apps/web/dist");
const chromium = process.env.AIS_E2E_CHROMIUM
  ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"].find(p => existsSync(p));
const evidence = process.env.AIS_E2E_EVIDENCE;
const scratchRoot = process.env.AIS_WEB_E2E_SCRATCH ?? tmpdir();

const NOW = Date.now();
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString();
const H = 3_600_000;
const LONG_ERROR = "the provider answered a dead-grant code; only a new login helps VeryLongUnbrokenTokenVeryLongUnbrokenTokenVeryLongUnbrokenToken";

const gw = (tool: string, identity: string, over: Partial<NonNullable<RenewalRow["gateway"]>> = {}): RenewalRow => ({
  tool, identity, renewer: "gateway", note: "", host: null,
  gateway: { provider: tool, identity, lastRefreshAt: iso(-2 * H), lastRefreshReplica: "pod-1", lastError: null, expiresAt: iso(6 * H), nextRefreshAt: iso(2 * H), revoked: false, ...over },
});
const RENEWALS: RenewalRow[] = [
  gw("claude", "SYNTHETIC_FIXTURE-claude-healthy"),
  gw("codex", "SYNTHETIC_FIXTURE-codex-healthy"),
  gw("codex", "SYNTHETIC_FIXTURE-codex-revoked-with-a-very-long-identity-name", { revoked: true, expiresAt: null, nextRefreshAt: null, lastError: { at: iso(-6 * H), code: "refresh_token_invalidated", detail: LONG_ERROR } }),
  { tool: "kimi", identity: "SYNTHETIC_FIXTURE-kimi-host", renewer: "host", gateway: null, note: "", host: { lastAttemptAt: iso(-H), lastSuccessAt: iso(-H), lastError: null, lastDetail: null, revoked: false, consecutiveFailures: 0, running: false } },
  { tool: "claude", identity: "SYNTHETIC_FIXTURE-pool", renewer: "pool", gateway: null, note: "", host: null },
];
const AUTH: AuthResponse = {
  entries: [
    { toolName: "claude", identity: "SYNTHETIC_FIXTURE-claude-healthy", kind: "oauth", state: "ok", detail: "via gateway: renewed", fixable: ["login"], expiresAt: iso(6 * H), account: { source: "gateway-member", email: "SYNTHETIC_FIXTURE@example.invalid" } },
    { toolName: "codex", identity: "SYNTHETIC_FIXTURE-codex-healthy", kind: "oauth", state: "ok", detail: "via gateway: renewed", fixable: [], expiresAt: iso(6 * H) },
    { toolName: "codex", identity: "SYNTHETIC_FIXTURE-codex-revoked-with-a-very-long-identity-name", kind: "oauth", state: "expired", detail: "refresh token revoked at the gateway: re-login required", fixable: ["login"] },
    { toolName: "kimi", identity: "SYNTHETIC_FIXTURE-kimi-host", kind: "oauth", state: "ok", detail: "token valid", fixable: ["refresh", "login"], expiresAt: iso(20 * H) },
    { toolName: "kimi", identity: "SYNTHETIC_FIXTURE-kimi-plain", kind: "oauth", state: "ok", detail: "token valid", fixable: ["refresh", "login"], expiresAt: iso(20 * H) },
    { toolName: "zai", identity: "SYNTHETIC_FIXTURE-zai-key", kind: "apikey", state: "ok", detail: "key present", fixable: ["zai-key"] },
    { toolName: "claude", identity: "SYNTHETIC_FIXTURE-pool", kind: "none", state: "gateway", detail: "pool", fixable: [] },
    { toolName: "codex", identity: "SYNTHETIC_FIXTURE-retired", kind: "oauth", state: "retired", detail: "retired", fixable: ["login"] },
  ],
};
const REFRESH: AuthRefreshResponse = { results: [], rows: RENEWALS, gateway: { state: "ok" } };
// Every read of the page is synthetic. The daemon here has an empty home, and its limits and usage scans can keep it busy for
// longer than a test waits (it answered nothing for 20 s after the 45 s limits cache ran out), so no test may depend on its speed.
const ANSWERS: Record<string, unknown> = {
  "/api/auth": AUTH,
  "/api/auth/flows": { flows: [] },
  "/api/auth/refresh": REFRESH,
  "/api/identities": { registries: [] },
  "/api/limits": { results: [], cached: true, fetchedAt: new Date(NOW).toISOString() },
  "/api/pools/usage": { todayKey: "2026-12-01", weekStartKey: "2026-11-25", pools: [], gateway: { today: { configured: false, rows: [] }, week: { configured: false, rows: [] } } },
  "/api/limits/auto-reset": { configured: false },
  "/api/usage": { results: [], generatedAt: new Date(NOW).toISOString(), cached: true },
};
/** Active identity keys the list must show, one row each. Retired entries stay hidden. */
const KEYS = AUTH.entries.filter((e) => e.state !== "retired").map((e) => `${e.toolName}/${e.identity}`);

/** Runs in the page before each document: it answers the auth routes with the synthetic data. */
function authStub(answers: Record<string, unknown>): void {
  const real = window.fetch.bind(window);
  const stub = (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(raw, location.href);
    if (u.origin === location.origin && u.pathname === "/api/events") {
      // Synthetic ready stream: keeps ConsoleEvents idle on the daemon so background scans do not stall static serving.
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("event: ready\ndata: {}\n\n"));
          init?.signal?.addEventListener("abort", () => { try { controller.close(); } catch { /* closed */ } }, { once: true });
        },
      });
      return Promise.resolve(new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } }));
    }
    const answer = u.origin === location.origin && (init?.method ?? "GET") === "GET" && Object.hasOwn(answers, u.pathname) ? answers[u.pathname] : undefined;
    return answer === undefined
      ? real(input, init)
      : Promise.resolve(new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }));
  };
  window.fetch = Object.assign(stub, { preconnect: window.fetch.preconnect });
}

/** Runs in the page after authStub: it answers the renewal report late and with one more row that the auth probe does not list. */
function slowRenewalStub(report: unknown, delayMs: number): void {
  const inner = window.fetch.bind(window);
  const stub = (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(raw, location.href);
    if (u.origin !== location.origin || u.pathname !== "/api/auth/refresh" || (init?.method ?? "GET") !== "GET") return inner(input, init);
    return new Promise<Response>((resolve) => setTimeout(() => resolve(new Response(JSON.stringify(report), { status: 200, headers: { "content-type": "application/json" } })), delayMs));
  };
  window.fetch = Object.assign(stub, { preconnect: window.fetch.preconnect });
}

let runDir = "";
let daemon: ReturnType<typeof Bun.spawn> | undefined;
let chrome: ReturnType<typeof Bun.spawn> | undefined;
let cdp: Cdp | undefined;
let page: Session;
let base = "";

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

async function freePort(): Promise<number> {
  const s = Bun.serve({ port: 0, fetch: () => new Response("") });
  const port = s.port as number;
  await s.stop(true);
  return port;
}

async function setViewport(width: number, height: number): Promise<void> {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: width < 600 });
}

/** Opens the Identities page and waits for one card per account. */
/** The console saves page filters in localStorage. One browser profile serves every test of this file, so each navigation starts with an empty store. */
async function freshStorage(): Promise<void> {
  await page.send("Storage.clearDataForOrigin", { origin: base, storageTypes: "local_storage" });
}

async function openIdentities(search = "", rows = KEYS.length, path = "/identities"): Promise<void> {
  await freshStorage();
  await page.send("Page.navigate", { url: `${base}${path}${search}` });
  await waitFor("account cards", 20_000, async () => (await page.eval<number>(`document.querySelectorAll('main [data-slot=card][data-key]').length`)) === rows);
  await page.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
}

/** Opens the detail route of one account (a side sheet on a wide screen, a page on a phone) and waits for its login part. */
async function openDetail(key: string): Promise<void> {
  const [tool, ...rest] = key.split("/");
  await freshStorage();
  await page.send("Page.navigate", { url: `${base}/identities/${tool}/${rest.join("/")}` });
  await waitFor("the detail", 20_000, () => page.eval<boolean>(`!!document.querySelector('[data-slot=account-detail] [data-slot=login-section]:not([aria-busy])')`));
  await page.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
}

interface Measure { scrollWidth: number; clientWidth: number; offenders: string[]; clipped: string[]; spills: string[]; gaps: string[]; tables: number; text: string }

const rowKeys = () => page.eval<string[]>(`[...document.querySelectorAll('main [data-slot=card][data-key]')].map(r => r.getAttribute('data-key'))`);
const search = () => page.eval<string>("location.search");

/** The report of the page: overflow, and the login part of each card (clipping, spills, empty grid cells). */
/** The page and the side sheet of a detail route (the sheet is a portal outside main). */
const SCOPE = ":is(main, [data-slot=sheet-content])";
/** The detail only: on a wide screen the list stays mounted behind the sheet. */
const DETAIL = "[data-slot=account-detail]";
const MEASURE = `(() => {
  const de = document.documentElement;
  const vw = de.clientWidth;
  const offenders = [];
  for (const el of document.querySelectorAll('${SCOPE} *')) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.right <= vw + 1) continue;
    // A row of filters scrolls sideways inside its own box. That is not a page overflow.
    let scrolls = false;
    for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
      const o = getComputedStyle(p).overflowX;
      if (o === 'auto' || o === 'scroll' || o === 'hidden') { scrolls = true; break; }
    }
    if (!scrolls) offenders.push(el.tagName.toLowerCase() + '.' + String(el.className).slice(0, 60) + ' right=' + Math.round(r.right));
  }
  const sections = [...document.querySelectorAll('${SCOPE} [data-slot=login-section]')];
  const clipped = sections.flatMap(s => [...s.querySelectorAll('*')]).filter(el => {
    const cs = getComputedStyle(el);
    return el.getBoundingClientRect().width > 1 && (cs.overflowX !== 'visible' || el.classList.contains('truncate')) && el.scrollWidth > el.clientWidth + 1;
  }).map(el => el.tagName.toLowerCase() + '.' + String(el.className).slice(0, 60));
  // An element that runs past its own cell covers the text of the next cell. Overflow is visible there, so clipping tests miss it.
  const spills = [];
  for (const cell of document.querySelectorAll('${SCOPE} [data-slot=login-cell]')) {
    const c = cell.getBoundingClientRect();
    for (const el of cell.querySelectorAll('*')) {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && (r.right > c.right + 1 || r.left < c.left - 1)) spills.push(el.tagName.toLowerCase() + '.' + String(el.className).slice(0, 40) + ' by=' + Math.round(Math.max(r.right - c.right, c.left - r.left)));
    }
  }
  // Each line of cells must fill the grid of the login part: an empty grid cell would leave a hole.
  const gaps = [];
  for (const section of sections) {
    const grid = section.querySelector('div.grid');
    if (!grid) continue;
    const g = grid.getBoundingClientRect();
    const lines = new Map();
    for (const ch of grid.children) {
      const r = ch.getBoundingClientRect();
      const k = Math.round(r.y);
      const l = lines.get(k) ?? { l: Infinity, r: -Infinity };
      l.l = Math.min(l.l, r.left);
      l.r = Math.max(l.r, r.right);
      lines.set(k, l);
    }
    for (const l of lines.values()) if (l.l > g.left + 1 || l.r < g.right - 1) gaps.push(section.closest('[data-key]')?.getAttribute('data-key'));
  }
  return { scrollWidth: de.scrollWidth, clientWidth: vw, offenders: offenders.slice(0, 8), clipped: clipped.slice(0, 8), spills: spills.slice(0, 8), gaps: [...new Set(gaps)].slice(0, 8), tables: document.querySelectorAll('${SCOPE} table').length, text: [...document.querySelectorAll('${SCOPE}')].map(e => e.innerText).join('\\n') };
})()`;

beforeAll(async () => {
  if (!chromium) throw new Error("no Chromium found; set AIS_E2E_CHROMIUM");
  if (!existsSync(join(distDir, "index.html"))) throw new Error(`apps/web is not built (${distDir}/index.html missing); run pnpm build in apps/web`);
  await mkdir(scratchRoot, { recursive: true });
  runDir = await mkdtemp(join(scratchRoot, "ais-web-auth-e2e-"));
  const home = join(runDir, "home");
  await mkdir(home, { recursive: true });
  const port = await freePort();
  base = `http://127.0.0.1:${port}`;
  daemon = Bun.spawn(["bun", join(repoRoot, "src/ais.ts"), "web", "--serve-internal", `--port=${port}`], {
    cwd: home,
    stdout: "ignore",
    stderr: Bun.file(join(runDir, "daemon.log")),
    env: {
      ...process.env,
      HOME: home,
      AIS_WEB_STATE_DIR: join(runDir, "state"),
      AIS_WEB_DIST: distDir,
      AIS_SPEND_GUARD: "0",
      AIS_AUTH_REFRESH_INTERVAL_MS: "0",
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
  await page.send("Page.addScriptToEvaluateOnNewDocument", { source: `(${authStub.toString()})(${JSON.stringify(ANSWERS)})` });
}, 150_000);

afterAll(async () => {
  try { cdp?.close(); } catch { /* gone */ }
  if (chrome) { chrome.kill(); await chrome.exited; }
  if (daemon) { daemon.kill(); await daemon.exited; }
  if (runDir) await rm(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}, 60_000);

test("Reauthenticate starts a healthy account's login and opens the key editor for a key account", async () => {
  await openIdentities();
  const request = await page.eval<unknown>(`new Promise(resolve => {
    const previous = window.fetch;
    window.fetch = (input, init) => {
      if (input !== "/api/auth/login") return previous(input, init);
      resolve({ method: init.method, body: JSON.parse(init.body) });
      return Promise.resolve(Response.json({ kind: "terminal", spawned: false, command: "SYNTHETIC_FIXTURE" }));
    };
    document.querySelector('main [data-key="codex/SYNTHETIC_FIXTURE-codex-healthy"] [data-slot=login-actions] button').click();
  })`);
  expect(request).toEqual({ method: "POST", body: { tool: "codex", identity: "SYNTHETIC_FIXTURE-codex-healthy", redirectToConsole: true } });
  await page.eval(`document.querySelector('main [data-key="zai/SYNTHETIC_FIXTURE-zai-key"] [data-slot=login-actions] button').click()`);
  await waitFor("the API key dialog", 20_000, () => page.eval<boolean>(`!!document.querySelector('[role=dialog] #api-key-input')`));
}, 60_000);

test("a failed auth probe leaves Reauthenticate available in the account detail", async () => {
  // The renewal report still names this account when the login status request fails.
  const failed = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
    const previous = window.fetch;
    window.fetch = (input, init) => input === "/api/auth"
      ? Promise.resolve(Response.json({ error: "SYNTHETIC_FIXTURE" }, { status: 503 }))
      : previous(input, init);
  })()` });
  try {
    await openDetail("codex/SYNTHETIC_FIXTURE-codex-healthy");
    const label = await page.eval<string>(`document.querySelector('[data-slot=account-detail] [data-slot=login-actions] button:enabled').textContent.trim()`);
    expect(label).toBe("Reauthenticate");
  } finally {
    await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: failed.identifier });
  }
}, 60_000);

const WIDTHS = [360, 600, 800, 1000, 1280, 1366, 1440, 1536, 1680, 1920];

for (const vp of [{ width: 360, height: 740 }, { width: 1280, height: 900 }, { width: 1920, height: 1000 }]) {
  describe(`Identities page at ${vp.width}x${vp.height}`, () => {
    test("the list holds one compact card for each identity and tool", async () => {
      await setViewport(vp.width, vp.height);
      await openIdentities();
      expect((await rowKeys()).sort()).toEqual([...KEYS].sort());
      const m = await page.eval<Measure>(MEASURE);
      const detail = JSON.stringify({ ...m, text: undefined });
      // One page: no separate renewal table, no second card.
      expect(m.tables, detail).toBe(0);
      expect(m.text).not.toContain("Scheduled credential renewal");
      // A compact card keeps the name, the provider and the login state. The login fields moved to the detail.
      for (const text of ["Logged in", "Expired", "Via gateway"]) expect(m.text.toLowerCase(), text).toContain(text.toLowerCase());
      expect(m.text.toLowerCase(), "retired identity stays hidden").not.toContain("synthetic_fixture-retired");
      for (const label of ["Last renewal", "Next renewal", "Renewed by", "Renewal status", "Detail and last error"]) expect(m.text.toLowerCase(), label).not.toContain(label.toLowerCase());
      expect(await page.eval<number>(`document.querySelectorAll('main [data-slot=login-section]').length`)).toBe(0);
      for (const key of KEYS) {
        const count = await page.eval<number>(`[...document.querySelectorAll('main [data-key="${key}"] [data-slot=login-actions] button')]
          .filter(b => b.textContent.trim() === "Reauthenticate" && !b.disabled).length`);
        expect(count, key).toBe(key === "claude/SYNTHETIC_FIXTURE-pool" ? 0 : 1);
      }
      expect(await page.eval<number>(`document.querySelectorAll('main [data-key="codex/SYNTHETIC_FIXTURE-retired"]').length`)).toBe(0);
      expect(m.scrollWidth <= m.clientWidth, detail).toBe(true);
      expect(m.offenders, detail).toEqual([]);
      if (evidence) {
        await mkdir(evidence, { recursive: true });
        await writeFile(join(evidence, `identities-list-${vp.width}.png`), await page.send<{ data: string }>("Page.captureScreenshot", { format: "png", captureBeyondViewport: true }).then((r) => Buffer.from(r.data, "base64")));
      }
    }, 60_000);

    test("the detail of each identity holds every login field and action", async () => {
      await setViewport(vp.width, vp.height);
      let text = "";
      const counts = { hostRenewal: 0, kimiHostRefresh: 0, kimiPlainRefresh: 0, refreshNow: 0 };
      for (const key of KEYS) {
        await openDetail(key);
        const m = await page.eval<Measure>(MEASURE);
        const detail = JSON.stringify({ key, ...m, text: undefined });
        text += `\n${m.text}`;
        expect(m.tables, detail).toBe(0);
        const buttons = (label: string) => page.eval<number>(`[...document.querySelectorAll(${JSON.stringify(DETAIL)} + ' button')].filter(b => b.textContent.trim() === ${JSON.stringify(label)}).length`);
        counts.hostRenewal += await buttons("Run host renewal");
        expect(await buttons("Reauthenticate"), key).toBe(key === "claude/SYNTHETIC_FIXTURE-pool" ? 0 : 1);
        counts.refreshNow += await buttons("Refresh now");
        if (key === "kimi/SYNTHETIC_FIXTURE-kimi-host") counts.kimiHostRefresh += await buttons("Refresh token");
        if (key === "kimi/SYNTHETIC_FIXTURE-kimi-plain") counts.kimiPlainRefresh += await buttons("Refresh token");
        if (key === "kimi/SYNTHETIC_FIXTURE-kimi-plain") {
          expect(await page.eval<string>(`[...document.querySelectorAll(${JSON.stringify(DETAIL)} + ' button')].find(b => b.textContent.trim() === 'Refresh token').title`)).toContain("only when it has expired");
        }
        expect(m.scrollWidth <= m.clientWidth, detail).toBe(true);
        expect(m.offenders, detail).toEqual([]);
        expect(m.clipped, detail).toEqual([]);
        expect(m.spills, detail).toEqual([]);
        expect(m.gaps, detail).toEqual([]);
      }
      for (const label of ["Auth state", "Kind", "Expires", "Last renewal", "Next renewal", "Renewed by", "Renewal status", "Detail and last error"]) expect(text.toLowerCase(), label).toContain(label.toLowerCase());
      expect(text).toContain("refresh_token_invalidated");
      expect(text).toContain("Gateway");
      // The renewal status of each kind of card, and the probe detail of a healthy one.
      for (const t of ["Sign-in needed", "Renewing", "Members renewed by the gateway", "token valid", "via gateway: renewed", "oauth", "apikey"]) expect(text, t).toContain(t);
      // The host card offers the real renewal and no weaker refresh. A kimi login without a host renewal keeps "Refresh token", and its tooltip says what it does.
      expect(counts.hostRenewal).toBe(1);
      expect(counts.kimiHostRefresh).toBe(0);
      expect(counts.kimiPlainRefresh).toBe(1);
      expect(counts.refreshNow).toBe(0);
      if (evidence) {
        await mkdir(evidence, { recursive: true });
        await writeFile(join(evidence, `identities-detail-${vp.width}.png`), await page.send<{ data: string }>("Page.captureScreenshot", { format: "png", captureBeyondViewport: true }).then((r) => Buffer.from(r.data, "base64")));
      }
    }, 120_000);

    test("filter, sort and view come from the URL and a change replaces history", async () => {
      await setViewport(vp.width, vp.height);
      // The URL alone reproduces the view.
      await openIdentities("?status=attention&sort=attention", 1);
      expect(await rowKeys()).toEqual(["codex/SYNTHETIC_FIXTURE-codex-revoked-with-a-very-long-identity-name"]);
      // A card of a provider lists its active names in order.
      await openIdentities("?provider=codex&sort=name", 2);
      expect(await rowKeys()).toEqual([
        "codex/SYNTHETIC_FIXTURE-codex-healthy",
        "codex/SYNTHETIC_FIXTURE-codex-revoked-with-a-very-long-identity-name",
      ]);
      // Typing in the filter writes the URL with history replace.
      await openIdentities();
      const before = await page.eval<number>("history.length");
      await page.eval(`(() => { const i = document.querySelector('input[aria-label="Filter identities"]'); i.focus(); })()`);
      await page.send("Input.insertText", { text: "kimi-host" });
      await waitFor("filtered list", 5_000, async () => (await rowKeys()).length === 1);
      expect(await search()).toBe("?q=kimi-host");
      expect(await page.eval<number>("history.length")).toBe(before);
      expect(await rowKeys()).toEqual(["kimi/SYNTHETIC_FIXTURE-kimi-host"]);
    }, 60_000);

    test("the view switch writes view to the URL with history replace", async () => {
      await setViewport(vp.width, vp.height);
      await openIdentities("?sort=attention");
      const before = await page.eval<number>("history.length");
      const choose = (name: string) => page.eval(`[...document.querySelectorAll('main [role=radio]')].find(b => b.textContent.trim() === ${JSON.stringify(name)}).click()`);
      await choose("Per identity");
      await waitFor("the identity view URL", 5_000, async () => (await search()) === "?sort=attention&view=identity");
      // One group for each name: the view lists every login once, a row for each provider login.
      await waitFor("identity groups", 5_000, async () => (await page.eval<number>(`document.querySelectorAll('main [data-slot=identity-groups] > [data-slot=card]').length`)) === KEYS.length);
      expect(await page.eval<number>(`document.querySelectorAll('main [data-slot=account-row]').length`)).toBe(KEYS.length);
      await choose("Per provider");
      await waitFor("the plain provider URL", 5_000, async () => (await search()) === "?sort=attention");
      expect((await rowKeys()).length).toBe(KEYS.length);
      expect(await page.eval<number>("history.length")).toBe(before);
    }, 60_000);

    test("an unknown provider in the URL shows every provider and the address is corrected with history replace", async () => {
      await setViewport(vp.width, vp.height);
      await openIdentities("?provider=nope&sort=attention");
      expect((await rowKeys()).sort()).toEqual([...KEYS].sort());
      await waitFor("corrected URL", 5_000, async () => (await search()) === "?sort=attention");
      expect(await page.eval<boolean>(`document.querySelector('main').innerText.includes('No matches')`)).toBe(false);
      expect(await page.eval<string>(`document.querySelector('main button[aria-label^="Provider:"]').getAttribute('aria-label')`)).toBe("Provider: All providers");
    }, 60_000);

    test("every control is reachable with the keyboard and shows its focus", async () => {
      await setViewport(vp.width, vp.height);
      await openIdentities();
      // The Tab stops of the page: links, inputs, buttons and selects. A radio that is not the chosen one is reached with the arrow keys.
      const stops = `main a[href], main input:not([disabled]), main button:not([disabled]):not([tabindex="-1"]), main [role=combobox]:not([disabled])`;
      const total = await page.eval<number>(`document.querySelectorAll(${JSON.stringify(stops)}).length`);
      expect(total).toBeGreaterThan(8);
      // The Tab order starts at the top of the page, so every focusable element outside main (nav, header) costs one press.
      const outside = await page.eval<number>(`[...document.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [role=combobox], [tabindex]:not([tabindex="-1"])')].filter((el) => !el.closest('main')).length`);
      await page.eval(`document.querySelector('main').scrollIntoView(); document.activeElement && document.activeElement.blur()`);
      const seen = new Set<string>();
      const unfocused: string[] = [];
      for (let i = 0; i < total + outside + 4; i++) {
        await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Tab", code: "Tab", windowsVirtualKeyCode: 9 });
        const f = await page.eval<{ inMain: boolean; label: string; ring: boolean; visible: boolean } | null>(`(() => {
          const el = document.activeElement;
          if (!el || el === document.body) return null;
          const cs = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          return { inMain: !!el.closest('main'), label: (el.getAttribute('aria-label') || el.textContent || el.tagName).trim().slice(0, 40) + '#' + [...document.querySelectorAll('main *')].indexOf(el), ring: (cs.boxShadow && cs.boxShadow !== 'none') || (cs.outlineStyle !== 'none' && parseFloat(cs.outlineWidth) > 0), visible: r.width > 0 && r.height > 0 && r.right > 0 && r.left < innerWidth };
        })()`);
        if (!f || !f.inMain) continue;
        seen.add(f.label);
        if (!f.ring) unfocused.push(f.label);
        expect(f.visible, f.label).toBe(true);
      }
      expect(seen.size, JSON.stringify([...seen])).toBeGreaterThanOrEqual(total);
      expect(unfocused, "controls without a visible focus ring").toEqual([]);
    }, 120_000);
  });
}

// The cards stay whole at every width: nothing runs past the page or into a neighbour cell, and no grid cell is empty.
for (const width of WIDTHS) {
  describe(`Identities cards at a ${width} px screen`, () => {
    test("the compact list and each login part of a detail are full and nothing spills", async () => {
      await setViewport(width, 900);
      await openIdentities();
      const list = await page.eval<Measure>(MEASURE);
      const listDetail = JSON.stringify({ ...list, text: undefined });
      expect(list.scrollWidth <= list.clientWidth, listDetail).toBe(true);
      expect(list.offenders, listDetail).toEqual([]);
      for (const key of ["codex/SYNTHETIC_FIXTURE-codex-revoked-with-a-very-long-identity-name", "kimi/SYNTHETIC_FIXTURE-kimi-host"]) {
        await openDetail(key);
        const m = await page.eval<Measure>(MEASURE);
        const detail = JSON.stringify({ key, ...m, text: undefined });
        expect(m.scrollWidth <= m.clientWidth, detail).toBe(true);
        expect(m.offenders, detail).toEqual([]);
        expect(m.clipped, detail).toEqual([]);
        expect(m.spills, detail).toEqual([]);
        expect(m.gaps, detail).toEqual([]);
      }
      if (evidence && [360, 1280, 1440, 1920].includes(width)) {
        await openIdentities();
        await mkdir(evidence, { recursive: true });
        await writeFile(join(evidence, `identities-cards-${width}.png`), await page.send<{ data: string }>("Page.captureScreenshot", { format: "png", captureBeyondViewport: true }).then((r) => Buffer.from(r.data, "base64")));
      }
    }, 60_000);
  });
}

describe("Identities page while the renewal report is slow", () => {
  test("a provider that only the renewal report knows stays in the URL", async () => {
    await setViewport(1280, 900);
    const grok: RenewalRow = gw("grok", "SYNTHETIC_FIXTURE-grok-renewal-only");
    const slow = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", { source: `(${slowRenewalStub.toString()})(${JSON.stringify({ ...REFRESH, rows: [...RENEWALS, grok] })}, 1500)` });
    try {
      await freshStorage();
      await page.send("Page.navigate", { url: `${base}/identities?provider=grok` });
      // The auth probe answers at once. The renewal report is still 1.5 s away.
      await sleep(700);
      expect(await search(), "URL while the renewal report is pending").toBe("?provider=grok");
      await waitFor("the grok card", 20_000, async () => (await rowKeys()).length === 1);
      expect(await rowKeys()).toEqual(["grok/SYNTHETIC_FIXTURE-grok-renewal-only"]);
      expect(await page.eval<string>(`document.querySelector('main [data-slot=login-actions] button').textContent.trim()`)).toBe("Reauthenticate");
      await sleep(300);
      expect(await search(), "URL after both answers").toBe("?provider=grok");
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier: slow.identifier });
    }
  }, 60_000);
});

describe("old Auth and Limits addresses", () => {
  const pathAndSearch = () => page.eval<string>("location.pathname + location.search");

  test("/auth opens Identities, keeps the filters that still mean something and leaves no history entry of its own", async () => {
    await setViewport(1280, 900);
    // The browser keeps at most 50 entries, so `history.length` stops growing after a long run. Going back tells the same thing:
    // a redirect that pushed an entry would leave the old address behind the new one.
    await openIdentities("?q=marker", 0);
    await freshStorage();
    await page.send("Page.navigate", { url: `${base}/auth` });
    await waitFor("the redirect", 20_000, async () => (await rowKeys()).length === KEYS.length);
    expect(await pathAndSearch()).toBe("/identities");
    await page.eval("history.back()");
    await waitFor("the entry before", 10_000, async () => (await pathAndSearch()) === "/identities?q=marker");
    await freshStorage();
    await page.send("Page.navigate", { url: `${base}/auth` });
    await waitFor("the redirect again", 20_000, async () => (await rowKeys()).length === KEYS.length);
    await freshStorage();
    await page.send("Page.navigate", { url: `${base}/auth?tool=codex&state=attention&sort=identity&dir=desc` });
    await waitFor("the filtered cards", 20_000, async () => (await rowKeys()).length === 1);
    expect(await pathAndSearch()).toBe("/identities?provider=codex&sort=name&status=attention");
    expect(await rowKeys()).toEqual(["codex/SYNTHETIC_FIXTURE-codex-revoked-with-a-very-long-identity-name"]);
  }, 60_000);

  test("/limits and /limits/<provider> open Identities for that provider", async () => {
    await setViewport(1280, 900);
    await freshStorage();
    await page.send("Page.navigate", { url: `${base}/limits` });
    await waitFor("the redirect", 20_000, async () => (await rowKeys()).length === KEYS.length);
    expect(await pathAndSearch()).toBe("/identities");
    await freshStorage();
    await page.send("Page.navigate", { url: `${base}/limits/openai` });
    await waitFor("the codex cards", 20_000, async () => (await rowKeys()).length === 2);
    expect(await pathAndSearch()).toBe("/identities?provider=codex");
  }, 60_000);

  test("a pool link (a push notification) opens the pool page", async () => {
    await setViewport(1280, 900);
    await freshStorage();
    await page.send("Page.navigate", { url: `${base}/limits/pools/codex/SYNTHETIC_FIXTURE-pool?reset=1` });
    await waitFor("the pool page", 20_000, async () => (await page.eval<string>("location.pathname")) === "/identities/pools/codex/SYNTHETIC_FIXTURE-pool");
  }, 60_000);

  test("an account opens as a side sheet from its own address, and the sheet closes back to the list", async () => {
    await setViewport(1280, 900);
    await openIdentities("", KEYS.length, "/identities/codex/SYNTHETIC_FIXTURE-codex-healthy");
    await waitFor("the sheet", 10_000, () => page.eval<boolean>(`!!document.querySelector('[data-slot=sheet-content] [data-slot=account-detail]')`));
    expect(await page.eval<string>(`document.querySelector('[data-slot=sheet-content]').innerText`)).toContain("SYNTHETIC_FIXTURE-codex-healthy");
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await waitFor("the list", 10_000, async () => (await pathAndSearch()) === "/identities" && !(await page.eval<boolean>(`!!document.querySelector('[data-slot=sheet-content]')`)));
  }, 60_000);

  test("on a phone the same address is a page of its own with a way back", async () => {
    await setViewport(390, 844);
    await freshStorage();
    await page.send("Page.navigate", { url: `${base}/identities/codex/SYNTHETIC_FIXTURE-codex-healthy` });
    await waitFor("the detail page", 20_000, () => page.eval<boolean>(`!!document.querySelector('main [data-slot=account-detail]')`));
    expect(await page.eval<boolean>(`!document.querySelector('[data-slot=sheet-content]')`)).toBe(true);
    expect(await page.eval<string>(`[...document.querySelectorAll('main a')].find(a => a.textContent.trim() === 'Back to Identities').getAttribute('href')`)).toBe("/identities");
  }, 60_000);
});
