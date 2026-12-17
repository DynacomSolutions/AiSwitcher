// End-to-end: the built WebUI served by a real console daemon, driven in real Chromium over CDP at phone widths.
//
// Not picked up by plain `bun test` (the file name has no .test. part). Run from the repo root with:
//   (cd apps/web && pnpm install --frozen-lockfile && pnpm build) && bun run test:e2e:web
// Env: AIS_E2E_CHROMIUM (binary), AIS_E2E_EVIDENCE (dir for screenshots).
// Use AIS_E2E_LIVE_BASELINE=1 with the pre-change build to capture baseline screenshots for the live update cases.
//
// Asserts, for every route of apps/web/src/App.tsx at 360x740 and 390x844:
//   document.documentElement.scrollWidth <= clientWidth (no horizontal page overflow);
// and that on a narrow screen the menu button opens the navigation, Escape closes it, and following a link closes it.
// With a stubbed limits answer it also asserts on the Identities page (`/identities?provider=<tool>` and `?view=pools`,
// where /limits and /auth now redirect) at each width and at 1280x900: no reset line or badge clips text, no box cuts a
// countdown off, each countdown is in one piece inside its card, no line starts with the separator, and the plan badge
// stays clear of the status badge. The reset lines are found by their text, not by the markup.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Cdp, type Session } from "../../chrome-extension/test/e2e/cdp.ts";
import { countdownUntil } from "../src/lib/format.ts";
import { formatResetTimes } from "../src/lib/reset-time.ts";
import type { AutoResetResponse, LimitsResponse, PoolsUsageResponse, UsageResponse } from "../src/types/api.ts";

const repoRoot = join(import.meta.dir, "../../..");
const distDir = process.env.AIS_WEB_DIST ?? join(repoRoot, "apps/web/dist");
const chromium = process.env.AIS_E2E_CHROMIUM
  ?? ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable"].find(p => existsSync(p));
const evidence = process.env.AIS_E2E_EVIDENCE;
const liveBaseline = process.env.AIS_E2E_LIVE_BASELINE === "1";
const scratchRoot = process.env.AIS_WEB_E2E_SCRATCH ?? tmpdir();

const ROUTES = [
  "/", "/identities", "/limits", "/usage", "/usage?provider=anthropic&model=sonnet-x&since=30&g=week&metric=cost", "/usage/gateway", "/gateway-apps", "/gateway-apps/example", "/usage/models", "/usage/sources", "/usage/projects", "/usage/repos", "/usage/orgs", "/dashboard/processes", "/breakdown", "/breakdown/consumers",
  "/models", "/models/pool.claude", "/pricing", "/sessions", "/voice", "/auth", "/browsers", "/permissions", "/files", "/logs/resets", "/no-such-page",
  // The merged page: the other views, a detail page on a phone, and the old addresses (they redirect).
  "/identities?view=identity", "/identities?view=pools", "/identities/claude/claude-name-1-verylongunbrokentokenverylongunbrokentokenverylongunbrokentokenverylong",
  "/limits/anthropic", "/limits/pools/claude/example?reset=1",
];
const VIEWPORTS = [{ width: 360, height: 740 }, { width: 390, height: 844 }];
const LONG = "VeryLongUnbrokenTokenVeryLongUnbrokenTokenVeryLongUnbrokenTokenVeryLong";
// The e2e identities have no credentials, so the daemon never reports reset times. This synthetic answer does.
// 12 days and 17 hours give a long countdown text, so a reset line wraps at 360 px and on the desktop grid.
const RESET_AT = Date.now() + 12 * 86_400_000 + 17 * 3_600_000 + 23 * 60_000;
const RESET_ENDS_1 = new Date(Date.now() + 5 * 86_400_000).toISOString();
const RESET_ENDS_2 = new Date(Date.now() + 6 * 86_400_000).toISOString();
const SYNTHETIC_IDENTITY = { label: "Synthetic identity", configDir: "synthetic" };
const SYNTHETIC_LIMITS: LimitsResponse = {
  cached: false,
  fetchedAt: new Date().toISOString(),
  results: [
    {
      toolName: "claude",
      provider: "anthropic",
      identity: { name: "SYNTHETIC_FIXTURE-long-plan", ...SYNTHETIC_IDENTITY },
      status: "live",
      plan: "Self Serve Business Prolite",
      windows: [
        { label: "Session", category: "session", usedPercent: 40, resetsAtMs: RESET_AT },
        { label: "Week", category: "week", usedPercent: 95, resetsAtMs: RESET_AT + 86_400_000, note: "over budget: $1234.56 of $1000.00" },
        { label: "Month", category: "month", usedPercent: 100, resetsAtMs: RESET_AT - 60_000 }, // a reset in the past shows "now"
      ],
      manualReset: {
        availableCount: 2,
        grants: [
          { id: "SYNTHETIC_FIXTURE-claude-full", label: "Full reset", kind: "full", resetsLeft: 1, usableNow: true, paused: false, endsAt: RESET_ENDS_1 },
          { id: "SYNTHETIC_FIXTURE-claude-fable", label: "Fable reset", kind: "fable", resetsLeft: 1, usableNow: false, paused: false, endsAt: RESET_ENDS_2 },
        ],
      },
    },
    {
      toolName: "claude",
      provider: "anthropic",
      identity: { name: "SYNTHETIC_FIXTURE-short-plan", ...SYNTHETIC_IDENTITY },
      status: "live",
      plan: "Go",
      windows: [{ label: "Session", category: "session", usedPercent: 10, resetsAtMs: RESET_AT }],
    },
    {
      toolName: "codex",
      provider: "openai",
      identity: { name: "SYNTHETIC_FIXTURE-codex-credit", ...SYNTHETIC_IDENTITY },
      status: "live",
      gatewayManaged: true,
      capturedAt: "2026-11-26T09:00:00.000Z",
      windows: [{ label: "Week", category: "week", usedPercent: 70, resetsAtMs: RESET_AT }],
      manualReset: {
        availableCount: 2,
        label: "Full reset",
        creditExpiries: [
          { id: "RateLimitResetCredit_SYNTHETIC_FIXTURE_003", label: "Full reset", endsAt: RESET_ENDS_1 },
          { id: "RateLimitResetCredit_SYNTHETIC_FIXTURE_004", label: "Full reset", endsAt: RESET_ENDS_2 },
        ],
      },
    },
    {
      toolName: "codex",
      provider: "openai",
      identity: { name: "SYNTHETIC_FIXTURE-codex-other-credit", ...SYNTHETIC_IDENTITY },
      status: "live",
      gatewayManaged: true,
      windows: [],
      manualReset: { availableCount: 5 },
    },
    {
      toolName: "codex",
      provider: "openai",
      identity: { name: "SYNTHETIC_FIXTURE-codex-zero", ...SYNTHETIC_IDENTITY },
      status: "live",
      windows: [{ label: "Week", category: "week", usedPercent: 0, resetsAtMs: RESET_AT }],
      manualReset: { availableCount: 0 },
    },
    {
      toolName: "codex",
      provider: "openai",
      identity: { name: "SYNTHETIC_FIXTURE-codex-host-source", ...SYNTHETIC_IDENTITY },
      status: "live",
      windows: [],
      manualReset: { availableCount: 3, expiresAt: "Dec 31, 8:00 PM" },
    },
    {
      toolName: "codex",
      provider: "openai",
      identity: { name: "SYNTHETIC_FIXTURE-codex-stale", ...SYNTHETIC_IDENTITY },
      status: "live",
      windows: [],
      manualReset: { availableCount: 2, stale: true },
    },
    {
      toolName: "codex",
      provider: "openai",
      identity: { name: "SYNTHETIC_FIXTURE-codex-cached", ...SYNTHETIC_IDENTITY },
      status: "cached",
      windows: [],
      manualReset: { availableCount: 2 },
    },
    {
      toolName: "codex",
      provider: "openai",
      identity: { name: "SYNTHETIC_FIXTURE-codex-unknown", ...SYNTHETIC_IDENTITY },
      status: "unavailable",
      windows: [],
    },
    {
      toolName: "codex",
      provider: "openai",
      identity: { name: "SYNTHETIC_FIXTURE-codex-retired", ...SYNTHETIC_IDENTITY, retired: true },
      status: "live",
      gatewayManaged: true,
      windows: [],
      manualReset: { availableCount: 2 },
    },
    {
      toolName: "codex",
      provider: "openai",
      identity: { name: "SYNTHETIC_FIXTURE-codex-pool", ...SYNTHETIC_IDENTITY, swapPool: { accounts: ["member"] } },
      status: "live",
      gatewayManaged: true,
      windows: [],
      manualReset: { availableCount: 2 },
    },
  ],
};
// One pool with both identities. A pool card shows the reset of the window with the highest use of each member.
const SYNTHETIC_POOLS: PoolsUsageResponse = {
  todayKey: "2026-11-25",
  weekStartKey: "2026-11-19",
  pools: [{ tool: "claude", name: "SYNTHETIC_FIXTURE-pool", active: "SYNTHETIC_FIXTURE-long-plan", members: SYNTHETIC_LIMITS.results.filter((r) => r.toolName === "claude").map((r) => ({ name: r.identity.name, allowed: true })) }],
  gateway: { today: { configured: false, rows: [] }, week: { configured: false, rows: [] } },
};
const POOL_RESETS = SYNTHETIC_LIMITS.results.filter((r) => r.windows.length > 0).map((r) => r.windows.reduce((worst, w) => (w.usedPercent > worst.usedPercent ? w : worst)).resetsAtMs!);

/** What the page reports about the Limits cards. */
type LimitsCheck = { lines: number; wrapped: number; notes: number; poolLines: number; poolWrapped: number; plans: number; problems: string[] };

/** The left and the right edge of a box in the page, in px. */
type Box = { left: number; right: number };

/** One character of the rendered text of an element: its box and the character. */
type Char = { top: number; left: number; right: number; ch: string };

const LIMITS_ANSWERS: Record<string, unknown> = { "/api/limits": SYNTHETIC_LIMITS, "/api/pools/usage": SYNTHETIC_POOLS };

/**
 * Runs in the page before each document: it answers the limits routes with the synthetic data. The real fetch serves
 * each other path. The test sends the source of each page function with its `toString()`.
 */
function limitsStub(answers: Record<string, unknown>): void {
  const real = window.fetch.bind(window);
  const stub = (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(raw, location.href);
    const answer = u.origin === location.origin && Object.hasOwn(answers, u.pathname) ? answers[u.pathname] : undefined;
    return answer === undefined
      ? real(input, init)
      : Promise.resolve(new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }));
  };
  // The type of fetch has a preconnect member. The stub keeps the member of the page.
  window.fetch = Object.assign(stub, { preconnect: window.fetch.preconnect });
}

/** Adds one synthetic spend endpoint. It never reaches the console or a provider. */
function limitsAndSpendStub(answers: Record<string, unknown>): void {
  const real = window.fetch.bind(window);
  const calls: Array<{ path: string; method: string; body: string | null }> = [];
  const limitsCalls: string[] = [];
  const stub = (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(raw, location.href);
    if (u.origin === location.origin && u.pathname === "/api/limits") {
      limitsCalls.push(u.search);
      const queue = (window as unknown as { __aisLimitsQueue?: unknown[] }).__aisLimitsQueue;
      const answer = queue?.length ? queue.shift() : answers[u.pathname];
      return Promise.resolve(new Response(JSON.stringify(answer), { status: 200, headers: { "content-type": "application/json" } }));
    }
    if (u.origin === location.origin && Object.hasOwn(answers, u.pathname)) {
      return Promise.resolve(new Response(JSON.stringify(answers[u.pathname]), { status: 200, headers: { "content-type": "application/json" } }));
    }
    if (u.origin === location.origin && u.pathname.startsWith("/api/limits/codex/") && u.pathname.endsWith("/resets/use")) {
      calls.push({ path: u.pathname, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : null });
      const status = (window as unknown as { __aisCodexResetStatus?: number }).__aisCodexResetStatus ?? 200;
      const result = (window as unknown as { __aisCodexResetResult?: string }).__aisCodexResetResult ?? "nothing_to_reset";
      const reconciliation = (window as unknown as { __aisCodexReconciliation?: unknown }).__aisCodexReconciliation;
      return Promise.resolve(status === 200
        ? Response.json({ identity: "SYNTHETIC_FIXTURE-codex-credit", result, windowsReset: 0, ...(reconciliation ? { reconciliation } : {}) })
        : Response.json({ error: "Codex refused reset (SYNTHETIC_FIXTURE)" }, { status }));
    }
    return real(input, init);
  };
  Object.assign(window, { __aisCodexResetCalls: calls, __aisLimitsCalls: limitsCalls });
  window.fetch = Object.assign(stub, { preconnect: window.fetch.preconnect });
}

function autoResetSettingsStub(settings: Extract<AutoResetResponse, { configured: true }>): void {
  const previous = window.fetch.bind(window);
  const prefix = "/api/limits/";
  const calls: Array<{ provider: string; scope: string; name: string; enabled: boolean; csrf: string | null }> = [];
  const stub = (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const u = new URL(raw, location.href);
    if (u.origin !== location.origin || !u.pathname.startsWith(prefix) || !u.pathname.includes("auto-reset")) return previous(input, init);
    if (u.pathname === `${prefix}auto-reset` && init?.method === "GET") return Promise.resolve(Response.json(settings));
    const [, provider, , scope] = u.pathname.slice(prefix.length - 1).split("/");
    const body = JSON.parse(String(init?.body)) as { name: string; enabled: boolean };
    const view = settings.providers.find((row) => row.provider === provider);
    const row = view?.supported ? view.pools.find((r) => r.name === body.name) : undefined;
    // Automatic reset is a pool setting only. Any other scope is refused, as the console does.
    if (!row || scope !== "pool" || init?.method !== "PUT") return Promise.resolve(Response.json({ error: "invalid settings request" }, { status: 400 }));
    calls.push({ provider: provider!, scope, ...body, csrf: new Headers(init.headers).get("X-AIS-Console") });
    row.enabled = body.enabled;
    return Promise.resolve(Response.json({ provider, ...body }));
  };
  Object.assign(window, { __aisAutoResetSettingsCalls: calls });
  window.fetch = Object.assign(stub, { preconnect: window.fetch.preconnect });
}

/** Runs in the page: the innermost elements that show one of the given texts. The markup of the page does not matter. */
function withText(wanted: string[]): Element[] {
  const text = (el: Element) => (el.textContent ?? "").replace(/[\s\u00a0]+/g, " ").trim();
  const found = [...document.querySelectorAll(":is(main, [data-slot=sheet-content]) *")].filter((el) => wanted.includes(text(el)));
  return found.filter((el) => !found.some((o) => o !== el && el.contains(o)));
}

/**
 * Runs in the page. Finds the reset lines, the notes and the plan badges by their text, so the markup of the page is
 * free, and names each rule of the Limits cards that is broken.
 */
function limitCheck(
  args: { expected: string[]; times: string[]; notes: string[]; plans: string[] },
  withText: (wanted: string[]) => Element[],
): LimitsCheck {
  const R = (el: Element) => el.getBoundingClientRect();
  const text = (el: Element) => (el.textContent ?? "").replace(/[\s\u00a0]+/g, " ").trim();
  const inside = (r: Box, box: Box) => r.left >= box.left - 1 && r.right <= box.right + 1;
  // True when the element can hide part of its content.
  const guarded = (el: Element) => {
    const cs = getComputedStyle(el);
    return cs.overflowX !== "visible" || cs.overflowY !== "visible" || el.classList.contains("truncate");
  };
  const clips = (el: Element) => guarded(el) && el.scrollWidth > el.clientWidth + 1;
  // The content box of the card part an element is in. The header and the content of a card have the same box.
  const cardBox = (el: Element): Box => {
    const part = el.closest("[data-slot=card-content], [data-slot=card-header]") ?? el;
    const r = R(part);
    const cs = getComputedStyle(part);
    return {
      left: r.left + parseFloat(cs.paddingLeft) + parseFloat(cs.borderLeftWidth),
      right: r.right - parseFloat(cs.paddingRight) - parseFloat(cs.borderRightWidth),
    };
  };
  // One box for each character that has one, in the order of the text.
  const chars = (root: Element): Char[] => {
    const out: Char[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const value = node.nodeValue ?? "";
      for (let i = 0; i < value.length; i++) {
        const range = document.createRange();
        range.setStart(node, i);
        range.setEnd(node, i + 1);
        // A character in a span can give two rects. Their union is the box of the character.
        const r = range.getBoundingClientRect();
        if (r.width > 0) out.push({ top: r.top, left: r.left, right: r.right, ch: value[i]! });
      }
    }
    return out;
  };
  // The text of each line box, from the top line down. Characters whose tops are less than 4 px apart are on one line.
  const lineTexts = (cs: Char[]) => {
    const lines: Char[][] = [];
    for (const c of [...cs].sort((a, b) => a.top - b.top || a.left - b.left)) {
      const last = lines[lines.length - 1];
      if (last && c.top - last[0]!.top < 4) last.push(c);
      else lines.push([c]);
    }
    return lines.map((l) => [...l].sort((a, b) => a.left - b.left).map((c) => c.ch).join(""));
  };
  const boxOf = (cs: Char[]): Box => ({ left: Math.min(...cs.map((c) => c.left)), right: Math.max(...cs.map((c) => c.right)) });
  // A box up to the card that hides its overflow and holds part of a box outside its edge.
  const cutBy = (el: Element, box: Box): string | undefined => {
    const card = el.closest("[data-slot=card]");
    for (let a: Element | null = el; a; a = a.parentElement) {
      const cs = getComputedStyle(a);
      const hidden = ["hidden", "clip"].includes(cs.overflowX) || ["hidden", "clip"].includes(cs.overflowY);
      if (hidden && !inside(box, R(a))) return a.tagName.toLowerCase() + "." + String(a.className).slice(0, 60);
      if (a === card) break;
    }
    return undefined;
  };

  const problems: string[] = [];
  const root = document.documentElement;
  if (root.scrollWidth > root.clientWidth) problems.push(`page overflow: ${root.scrollWidth} > ${root.clientWidth}`);
  // One reset line: "<times> · <countdown>" on an identity card, "Resets <times> · <countdown>" on a pool card.
  const check = (el: Element) => {
    const full = text(el);
    const pool = full.startsWith("Resets ");
    const box = cardBox(el);
    const cs = chars(el);
    // The countdown is the end of the line.
    const countdown = full.slice(full.lastIndexOf(" · ") + 3);
    if (cs.length < countdown.length) {
      problems.push(`the line has no rendered text: "${full}"`);
      return { pool, wrapped: false };
    }
    const tail = cs.slice(-countdown.length);
    const tailBox = boxOf(tail);
    if (tail.map((c) => c.ch).join("") !== countdown) problems.push(`the countdown is not one run of characters: "${full}"`);
    if (clips(el) || [...el.querySelectorAll("*")].some(clips)) problems.push(`clipped text: "${full}"`);
    if (el.scrollWidth > el.clientWidth + 1) problems.push(`text wider than its box: "${full}"`);
    const cut = cutBy(el, tailBox);
    if (cut) problems.push(`the countdown is cut off by ${cut}: "${full}"`);
    if (lineTexts(tail).length !== 1) problems.push(`countdown over two lines: "${full}"`);
    if (!inside(tailBox, box)) problems.push(`countdown outside the card: "${full}"`);
    const lines = lineTexts(cs);
    // The separator can be a non-breaking space and a dot: both must stay off the start of a line.
    if (lines.some((l) => /^\s*\u00b7/.test(l))) problems.push(`a line starts with the separator: "${full}"`);
    if (!pool) {
      // The tooltip of the line shows the reset times.
      const title = el instanceof HTMLElement ? el.title : "";
      if (!args.times.includes(title)) problems.push(`the tooltip with the reset times is missing: "${full}"`);
      // A bound separator ends a line, so the line after it holds the countdown alone.
      const first = lines[lines.length - 2];
      const second = lines[lines.length - 1];
      if (lines.length > 1 && (!first?.endsWith("\u00b7") || !/^(in .+|now)$/.test(second ?? ""))) {
        problems.push(`a wrapped line does not end with the separator, or the line after it is not the countdown alone: ${JSON.stringify(lines)}`);
      }
    }
    return { pool, wrapped: lines.length > 1 };
  };
  let lines = 0;
  let wrapped = 0;
  let poolLines = 0;
  let poolWrapped = 0;
  for (const el of withText(args.expected)) {
    const r = check(el);
    if (r.pool) poolLines++;
    else lines++;
    if (r.wrapped) {
      if (r.pool) poolWrapped++;
      else wrapped++;
    }
  }
  const notes = withText(args.notes);
  for (const note of notes) {
    const box = cardBox(note);
    const r = R(note);
    if (clips(note) || !inside(r, box)) problems.push(`note clipped or outside the card: "${note.textContent}"`);
    if (r.right < box.right - 1) problems.push(`note is not at the right edge of the card: "${note.textContent}"`);
  }
  // The badge that shows a plan text, and the other badge of the same header: the status badge.
  let plans = 0;
  const badges = [...document.querySelectorAll(":is(main, [data-slot=sheet-content]) [data-slot=badge]")];
  for (const plan of badges.filter((b) => args.plans.includes(text(b)))) {
    plans++;
    const box = cardBox(plan);
    const header = plan.closest("[data-slot=card-header]");
    const status = header ? [...header.querySelectorAll("[data-slot=badge]")].find((b) => b !== plan) : undefined;
    if (!status) {
      problems.push(`plan badge without a status badge: "${plan.textContent}"`);
      continue;
    }
    if (clips(plan)) problems.push(`clipped plan badge: "${plan.textContent}"`);
    if (clips(status)) problems.push(`clipped status badge: "${status.textContent}"`);
    const p = R(plan);
    const s = R(status);
    if (!inside(p, box)) problems.push(`plan badge outside the card: "${plan.textContent}"`);
    if (!inside(s, box)) problems.push(`status badge outside the card: "${status.textContent}"`);
    if (p.left < s.right - 1 && s.left < p.right - 1 && p.top < s.bottom - 1 && s.top < p.bottom - 1) {
      problems.push(`plan badge covers the status badge: "${plan.textContent}"`);
    }
  }
  return { lines, wrapped, notes: notes.length, poolLines, poolWrapped, plans, problems };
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

async function post(path: string, body: unknown, method = "POST"): Promise<void> {
  const res = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", "x-ais-console": "1" }, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${await res.text()}`);
}

async function setViewport(width: number, height: number): Promise<void> {
  await page.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: true });
}

/** The console saves page filters in localStorage. One browser profile serves every test, so each navigation starts without saved filters. Other keys (panel widths) stay: a test reloads to prove them. */
async function freshStorage(): Promise<void> {
  await page.eval(`(() => { try { localStorage.removeItem("ais_console_filter_prefs_v1"); } catch {} })()`).catch(() => undefined);
}

async function open(route: string): Promise<void> {
  await freshStorage();
  await page.send("Page.navigate", { url: `${base}${route}` });
  await waitFor(`${route} to render`, 20_000, () => page.eval<boolean>("main_has_text()"));
  // Give data a bounded time to replace skeletons; a route that stays loading is still measured, in its loading state.
  await waitFor(`${route} data`, 4_000, () => page.eval<boolean>("main_ready()")).catch(() => undefined);
}

const DETAIL = "[data-slot=account-detail]";
/** The text of the open detail (a page on a phone, a side sheet on a wide screen). */
const DETAIL_TEXT = `(document.querySelector('${DETAIL}')?.innerText ?? '')`;

/** Opens the detail route of one account and waits until its card has data. */
async function openDetail(provider: string, identity: string): Promise<void> {
  await freshStorage();
  await page.send("Page.navigate", { url: `${base}/identities/${provider}/${identity}` });
  await waitFor(`the detail of ${identity}`, 15_000, () => page.eval<boolean>(`!!document.querySelector('${DETAIL} [data-slot=limits-section]:not([aria-busy])')`));
  await page.eval("new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))");
}

/** Closes the open detail and waits for the list. A phone has a link back, a wide screen a close button. */
async function closeDetail(): Promise<void> {
  const hasBack = await page.eval<boolean>(`!![...document.querySelectorAll('main a')].find((a) => a.textContent.trim() === 'Back to Identities')`);
  if (hasBack) await page.eval(`[...document.querySelectorAll('main a')].find((a) => a.textContent.trim() === 'Back to Identities').click()`);
  else {
    await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
    await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  }
  await waitFor("the list", 5_000, () => page.eval<boolean>(`!document.querySelector('${DETAIL}')`));
}

/** Runs in the page: what the compact cards of the matching accounts show. */
function compactCheck(prefix: string): { cards: number; windows: number; summaries: Record<string, string | null>; problems: string[]; text: string } {
  const problems: string[] = [];
  const summaries: Record<string, string | null> = {};
  let windows = 0;
  const cards = [...document.querySelectorAll<HTMLElement>(`main [data-slot=card][data-key^="${prefix}"]`)];
  for (const card of cards) {
    const key = card.getAttribute("data-key")!;
    summaries[key] = card.querySelector("[data-slot=reset-credits]")?.textContent?.trim() ?? null;
    const cardBox = card.getBoundingClientRect();
    for (const row of card.querySelectorAll<HTMLElement>("[data-slot=compact-window]")) {
      windows++;
      const text = (row.textContent ?? "").replace(/[\s\u00a0]+/g, " ").trim();
      if (!/\d+%/.test(text)) problems.push(`no percentage: "${text}"`);
      if (!/resets (in .+|now)$/.test(text)) problems.push(`no reset countdown: "${text}"`);
      const times = row.querySelector<HTMLElement>("[data-slot=reset-times]");
      if (times) {
        const r = times.getBoundingClientRect();
        if (r.right > cardBox.right + 1) problems.push(`countdown outside the card: "${text}"`);
        if (times.getClientRects().length !== 1 && times.getBoundingClientRect().height > 20) problems.push(`countdown over two lines: "${text}"`);
        if (times.scrollWidth > times.clientWidth + 1) problems.push(`countdown clipped: "${text}"`);
      }
      if (!row.querySelector("[role=progressbar]")) problems.push(`no bar: "${text}"`);
    }
    // The detail of the old card is gone from the list.
    const t = card.innerText;
    for (const gone of ["Last renewal", "Next renewal", "Renewed by", "Detail and last error", "Captured"]) {
      if (t.includes(gone)) problems.push(`the list card still shows "${gone}"`);
    }
  }
  const root = document.documentElement;
  if (root.scrollWidth > root.clientWidth) problems.push(`page overflow: ${root.scrollWidth} > ${root.clientWidth}`);
  return { cards: cards.length, windows, summaries, problems, text: document.querySelector("main")?.innerText ?? "" };
}

// The countdown text can change while the page renders. Each accepted instant gives one accepted text.
const COUNTDOWN_INSTANTS = [0, -20_000, -40_000, 5_000];

/** Opens an Identities route with the synthetic data and asserts the rules of the limit cards at one viewport. */
async function checkLimitsCards(
  width: number,
  height: number,
  route: string,
  counts: { lines: number; notes: number; plans: number; poolLines: number; wrappedAtLeast: number },
): Promise<void> {
  await setViewport(width, height);
  const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
    source: `(${limitsStub.toString()})(${JSON.stringify(LIMITS_ANSWERS)})`,
  });
  try {
    await open(route);
    const texts = (ms: number) =>
      COUNTDOWN_INSTANTS.map((dt) => {
        const countdown = countdownUntil(ms, Date.now() + dt);
        return countdown === "now" ? "now" : `in ${countdown}`;
      });
    const expected = [
      ...SYNTHETIC_LIMITS.results.flatMap((r) => r.windows.flatMap((w) => texts(w.resetsAtMs!).map((c) => `${formatResetTimes(w.resetsAtMs!)} · ${c}`))),
      ...POOL_RESETS.flatMap((ms) => texts(ms).map((c) => `Resets ${formatResetTimes(ms)} · ${c}`)),
    ];
    // Wait until each reset line of the route is on the page. A line is found by its text, so the page markup is free.
    try {
      await waitFor("limits rows", 10_000, async () =>
        (await page.eval<number>(`(${withText.toString()})(${JSON.stringify(expected)}).length`)) >= counts.lines + counts.poolLines);
    } catch (err) {
      const sampleMs = SYNTHETIC_LIMITS.results[0]!.windows[0]!.resetsAtMs!;
      const diag = await page.eval<{
        resetTexts: string[];
        userAgent: string;
        londonParts: Intl.DateTimeFormatPart[];
      }>(`(() => ({
        resetTexts: [...document.querySelectorAll(":is(main, [data-slot=sheet-content]) [data-slot=reset-times]")].map((el) => (el.textContent ?? "").replace(/[\\s\\u00a0]+/g, " ").trim()),
        userAgent: navigator.userAgent,
        londonParts: new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/London", weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" }).formatToParts(new Date(${sampleMs})),
      }))()`).catch((e) => ({ evalError: String(e) }));
      const bunLondonParts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/London",
        weekday: "short",
        day: "numeric",
        month: "short",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
        timeZoneName: "short",
      }).formatToParts(new Date(sampleMs));
      const baseMsg = err instanceof Error ? err.message : String(err);
      throw new Error(
        `${baseMsg} | expectedFirst4=${JSON.stringify(expected.slice(0, 4))} | bunLondonParts=${JSON.stringify(bunLondonParts)} | pageDiag=${JSON.stringify(diag)}`,
      );
    }
    await sleep(300);
    const resets = [...SYNTHETIC_LIMITS.results.flatMap((r) => r.windows.map((w) => w.resetsAtMs!)), ...POOL_RESETS];
    const times = [...new Set(resets.map((ms) => formatResetTimes(ms)))];
    const notes = [...new Set(SYNTHETIC_LIMITS.results.flatMap((r) => r.windows.flatMap((w) => (w.note ? [w.note] : []))))];
    const plans = [...new Set(SYNTHETIC_LIMITS.results.flatMap((r) => (r.plan ? [r.plan] : [])))];
    const checkArgs = JSON.stringify({ expected, times, notes, plans });
    const m = await page.eval<LimitsCheck>(`(${limitCheck.toString()})(${checkArgs}, ${withText.toString()})`);
    const detail = JSON.stringify(m);
    console.log(`limits cards at ${width}px ${route}: ${detail}`);
    expect(m.problems, detail).toEqual([]);
    expect(m.lines, detail).toBe(counts.lines);
    expect(m.wrapped, detail).toBeGreaterThanOrEqual(counts.wrappedAtLeast);
    expect(m.notes, detail).toBe(counts.notes);
    expect(m.plans, detail).toBe(counts.plans);
    expect(m.poolLines, detail).toBe(counts.poolLines);
    if (evidence) {
      await mkdir(evidence, { recursive: true });
      const name = route.replace(/^\/identities\??/, "").replaceAll(/[^a-z0-9]+/gi, "-") || "default";
      await writeFile(join(evidence, `${width}-identities-${name}.png`), await page.screenshot());
    }
  } finally {
    await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  }
}

/** Overflow report: page scroll width, and the widest offenders when it overflows. */
const MEASURE = `(() => {
  const de = document.documentElement;
  const vw = de.clientWidth;
  const offenders = [];
  for (const el of document.querySelectorAll('body *')) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.right > vw + 1) {
      let clipped = false;
      for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
        const o = getComputedStyle(p).overflowX;
        if (o === 'auto' || o === 'scroll' || o === 'hidden') { clipped = true; break; }
      }
      if (!clipped) offenders.push(el.tagName.toLowerCase() + '.' + String(el.className).slice(0, 80) + ' right=' + Math.round(r.right) + ' "' + (el.textContent || '').trim().slice(0, 40) + '"');
    }
  }
  return { scrollWidth: de.scrollWidth, clientWidth: vw, bodyScrollWidth: document.body.scrollWidth, offenders: offenders.slice(0, 8) };
})()`;

beforeAll(async () => {
  if (!chromium) throw new Error("no Chromium found; set AIS_E2E_CHROMIUM");
  if (!existsSync(join(distDir, "index.html"))) throw new Error(`apps/web is not built (${distDir}/index.html missing); run pnpm build in apps/web`);
  await mkdir(scratchRoot, { recursive: true });
  runDir = await mkdtemp(join(scratchRoot, "ais-web-e2e-"));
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
      PATH: (process.env.PATH ?? "")
        .split(":")
        .filter((dir) => dir && !existsSync(join(dir, "llama-cli")))
        .join(":"),
      AIS_LLAMA_BIN: "",
      HOME: home,
      AIS_WEB_STATE_DIR: join(runDir, "state"),
      AIS_WEB_DIST: distDir,
      AIS_SECRETS_FILE: join(home, ".secrets"),
      AIS_GATEWAY_ADMIN_URL: "",
      AIS_GATEWAY_ADMIN_TOKEN: "",
      AIS_SPEND_GUARD: "0",
      AIS_AUTH_REFRESH_INTERVAL_MS: "0",
    },
  });
  await waitFor("console daemon", 60_000, async () => (await fetch(`${base}/api/status`)).ok);

  // Identities with long, unbreakable names, labels, descriptions and paths: the worst case for a narrow screen.
  const lower = LONG.toLowerCase();
  for (const tool of ["claude", "codex", "kimi"]) {
    for (const i of [1, 2]) {
      const name = `${tool}-name-${i}-${lower}`;
      await post(`/api/identities/${tool}`, { name, label: `Label ${LONG} ${LONG}`, description: `Description ${LONG} ${LONG}`, configDir: join(runDir, "cfg", `${LONG}-${LONG}`, `${tool}${i}`) });
      await post(`/api/identities/${tool}/${name}/aliases`, { alias: `alias-${i}-${lower}` });
    }
  }
  await writeFile(join(runDir, "profile-marker"), "");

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
  // Evaluated in every document: the SPA has rendered text / has no skeleton left, and /api/events stays synthetic
  // unless a test installs its own fetch wrapper (so the daemon's ConsoleEvents observer never stalls static serving).
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `window.main_has_text = () => { const m = document.querySelector('main'); return !!m && m.innerText.trim().length > 0; };
      window.main_ready = () => !document.querySelector('main [data-slot=skeleton], main .animate-pulse');
      (() => {
        const real = window.fetch.bind(window);
        const stub = (input, init) => {
          const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          const u = new URL(raw, location.href);
          if (u.origin === location.origin && u.pathname === '/api/events') {
            const stream = new ReadableStream({
              start(controller) {
                controller.enqueue(new TextEncoder().encode('event: ready\\ndata: {}\\n\\n'));
                init?.signal?.addEventListener('abort', () => { try { controller.close(); } catch {} }, { once: true });
              },
            });
            return Promise.resolve(new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
          }
          return real(input, init);
        };
        window.fetch = Object.assign(stub, { preconnect: window.fetch.preconnect });
      })();`,
  });
}, 150_000);

afterAll(async () => {
  try { cdp?.close(); } catch { /* gone */ }
  if (chrome) { chrome.kill(); await chrome.exited; }
  if (daemon) { daemon.kill(); await daemon.exited; }
  if (runDir) await rm(runDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
}, 60_000);

for (const vp of VIEWPORTS) {
  describe(`${vp.width}x${vp.height}`, () => {
    for (const route of ROUTES) {
      test(`${route} has no horizontal page overflow`, async () => {
        await setViewport(vp.width, vp.height);
        await open(route);
        await sleep(150); // charts and late data settle
        const m = await page.eval<{ scrollWidth: number; clientWidth: number; bodyScrollWidth: number; offenders: string[] }>(MEASURE);
        if (evidence) {
          await mkdir(evidence, { recursive: true });
          await writeFile(join(evidence, `${vp.width}${route === "/" ? "-dashboard" : route.replaceAll(/[^a-z0-9]+/gi, "-")}.png`), await page.screenshot());
        }
        const detail = `${route}: scrollWidth ${m.scrollWidth} > clientWidth ${m.clientWidth}\n${m.offenders.join("\n")}`;
        expect(m.scrollWidth <= m.clientWidth, detail).toBe(true);
        expect(m.bodyScrollWidth <= m.clientWidth, detail).toBe(true);
      }, 40_000);
    }

    // The shared filter bar: its status line ("No filters" or the active count) must not cover any control.
    for (const route of ["/usage", "/identities", "/gateway-apps"]) {
      test(`${route} filter status covers no filter control`, async () => {
        await setViewport(vp.width, vp.height);
        await open(route);
        await sleep(150);
        const r = await page.eval<{ bars: number; overlaps: string[]; covered: string[] }>(`(() => {
          const overlap = (a, b) => a['left'] < b['right'] && b['left'] < a['right'] && a['top'] < b['bottom'] && b['top'] < a['bottom'];
          const bars = [...document.querySelectorAll('main [role=group][aria-label=Filters]')];
          const overlaps = [], covered = [];
          for (const bar of bars) {
            const status = bar.querySelector('[aria-live=polite]');
            const sr = status.getBoundingClientRect();
            const scroller = bar.firstElementChild.getBoundingClientRect();
            if (overlap(sr, scroller)) overlaps.push('status over the control row');
            for (const c of bar.firstElementChild.querySelectorAll('button, input, select, [role=combobox]')) {
              const cr = c.getBoundingClientRect();
              if (cr.width === 0 || cr.height === 0) continue;
              if (overlap(sr, cr)) overlaps.push((c.getAttribute('aria-label') || c.textContent || '').trim().slice(0, 30));
              // A control that scrolls into view must be the top element at its visible centre.
              const x = Math.min(Math.max(cr['left'] + cr.width / 2, scroller['left'] + 2), scroller['right'] - 2);
              const y = cr['top'] + cr.height / 2;
              if (x >= cr['left'] && x <= cr['right']) {
                const top = document.elementFromPoint(x, y);
                if (top && !c.contains(top) && !top.contains(c)) covered.push((c.getAttribute('aria-label') || c.textContent || '').trim().slice(0, 30));
              }
            }
          }
          return { bars: bars.length, overlaps, covered };
        })()`);
        expect(r.bars, `${route} has a filter bar`).toBeGreaterThan(0);
        expect(r.overlaps, `${route} status overlaps`).toEqual([]);
        expect(r.covered, `${route} covered controls`).toEqual([]);
      }, 40_000);
    }

    // The search box of every filter row stays usable: wide enough to read, and no filter control overlaps another.
    for (const [route, searchLabel] of [["/pricing", "Search models"], ["/identities", "Filter identities"], ["/gateway-apps", "Search apps and keys"]] as const) {
      test(`${route} search box is at least 160px wide and no filter control overlaps another`, async () => {
        await setViewport(vp.width, vp.height);
        await open(route);
        await sleep(500);
        const r = await page.eval<{ width: number; placeholder: string; overlaps: string[]; rowTop: number }>(`(() => {
          const overlap = (a, b) => a['left'] < b['right'] - 0.5 && b['left'] < a['right'] - 0.5 && a['top'] < b['bottom'] - 0.5 && b['top'] < a['bottom'] - 0.5;
          const search = document.querySelector('main input[aria-label=${JSON.stringify(searchLabel)}]');
          const row = document.querySelector('main [data-slot=filter-row]');
          const controls = [...row.querySelectorAll('button, input, select, [role=combobox], label')].filter(c => c.getBoundingClientRect().width > 0);
          const overlaps = [];
          for (let i = 0; i < controls.length; i++) for (let j = i + 1; j < controls.length; j++) {
            if (controls[i].contains(controls[j]) || controls[j].contains(controls[i])) continue;
            if (overlap(controls[i].getBoundingClientRect(), controls[j].getBoundingClientRect())) overlaps.push((controls[i].getAttribute('aria-label') || controls[i].textContent || '').trim().slice(0, 24) + ' x ' + (controls[j].getAttribute('aria-label') || controls[j].textContent || '').trim().slice(0, 24));
          }
          return { width: search.getBoundingClientRect().width, placeholder: search.placeholder, overlaps, rowTop: row.getBoundingClientRect().top };
        })()`);
        if (evidence && route === "/pricing") {
          await mkdir(evidence, { recursive: true });
          await writeFile(join(evidence, `d16-pricing-search-${vp.width}.png`), await page.screenshot());
        }
        expect(r.width, `${route} search width`).toBeGreaterThanOrEqual(160);
        expect(r.placeholder.length, `${route} placeholder`).toBeGreaterThan(0);
        expect(r.overlaps, `${route} overlapping controls`).toEqual([]);
        // The row is on screen from the first render: it does not move when data arrives.
        await sleep(1500);
        const top2 = await page.eval<number>(`document.querySelector('main [data-slot=filter-row]').getBoundingClientRect().top`);
        expect(Math.abs(top2 - r.rowTop), `${route} row jump`).toBeLessThanOrEqual(1);
      }, 40_000);
    }

    // The list shows a compact card: one bar per window with the percentage and the countdown, and at most one reset credit line.
    test("/identities?provider=claude shows compact cards with every reset countdown in full", async () => {
      await setViewport(vp.width, vp.height);
      const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
        source: `(${limitsStub.toString()})(${JSON.stringify(LIMITS_ANSWERS)})`,
      });
      try {
        await open("/identities?provider=claude");
        await waitFor("compact windows", 10_000, () => page.eval<boolean>(`document.querySelectorAll('main [data-key^="claude/SYNTHETIC_FIXTURE-"] [data-slot=compact-window]').length >= 4`));
        await sleep(300);
        const m = await page.eval<ReturnType<typeof compactCheck>>(`(${compactCheck.toString()})("claude/SYNTHETIC_FIXTURE-")`);
        const detail = JSON.stringify({ ...m, text: undefined });
        expect(m.problems, detail).toEqual([]);
        expect(m.windows, detail).toBe(4);
        // Only the types that the account has: the long plan has a Full and a Fable credit, the short plan none, so it has no reset block.
        expect(m.summaries["claude/SYNTHETIC_FIXTURE-long-plan"], detail).toContain("Reset credits (2)");
        expect(m.summaries["claude/SYNTHETIC_FIXTURE-long-plan"], detail).toContain("Use reset");
        expect(m.summaries["claude/SYNTHETIC_FIXTURE-short-plan"], detail).toBeNull();
        expect(m.text).not.toContain("No reset credits");
        if (evidence) {
          await mkdir(evidence, { recursive: true });
          await writeFile(join(evidence, `${vp.width}-identities-claude-compact.png`), await page.screenshot());
        }
      } finally {
        await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      }
    }, 40_000);

    // The full card moved to the detail: the plan, the notes and the long reset line with its times.
    test("the detail of a claude account keeps each reset countdown in full", async () => {
      await checkLimitsCards(vp.width, vp.height, "/identities/claude/SYNTHETIC_FIXTURE-long-plan", { lines: 3, notes: 1, plans: 1, poolLines: 0, wrappedAtLeast: vp.width === 360 ? 1 : 0 });
    }, 40_000);

    test("Anthropic and OpenAI reset controls match at this mobile width", async () => {
      const anthropic = await captureResetCard(vp.width, vp.height, "claude", "SYNTHETIC_FIXTURE-long-plan");
      const openai = await captureResetCard(vp.width, vp.height, "codex", "SYNTHETIC_FIXTURE-codex-credit");
      expect(anthropic.heading).toBe("Reset credits (2)");
      expect(openai.heading).toBe("Reset credits (2)");
      expect(openai.headingStyle).toBe(anthropic.headingStyle);
      expect(openai.actions).toBe(1);
      expect(openai.expiryRows).toBe(2);
    }, 40_000);

    test("Codex reset lines show only the types that an account has", async () => {
      await setViewport(vp.width, vp.height);
      const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
        source: `(${limitsStub.toString()})(${JSON.stringify(LIMITS_ANSWERS)})`,
      });
      try {
        // The list: reset credit detail and spend button for accounts with credits, none for accounts without.
        await open("/identities?provider=codex");
        await waitFor("Codex compact cards", 10_000, () => page.eval<boolean>(`!!document.querySelector('main [data-key="codex/SYNTHETIC_FIXTURE-codex-credit"] [data-slot=reset-credits]')`));
        const list = await page.eval<Record<string, string | null>>(`(${compactCheck.toString()})("codex/SYNTHETIC_FIXTURE-").summaries`);
        expect(list["codex/SYNTHETIC_FIXTURE-codex-credit"]).toContain("Reset credits (2)");
        expect(list["codex/SYNTHETIC_FIXTURE-codex-credit"]).toContain("Use reset");
        expect(list["codex/SYNTHETIC_FIXTURE-codex-other-credit"]).toContain("Reset credits (5)");
        expect(list["codex/SYNTHETIC_FIXTURE-codex-zero"]).toBeNull();
        expect(list["codex/SYNTHETIC_FIXTURE-codex-unknown"]).toBeNull();
        expect(await page.eval<boolean>(`document.querySelector('main').innerText.includes('No reset credits available')`)).toBe(false);
        expect(await page.eval<number>(`document.querySelectorAll('main [data-key="codex/SYNTHETIC_FIXTURE-codex-credit"] button[aria-label^="Use reset on"]').length`)).toBe(1);

        // The detail of an account with two credits: the count, each expiry and the kind badge.
        await openDetail("codex", "SYNTHETIC_FIXTURE-codex-credit");
        const state = await page.eval<{ positive: boolean; expiryCount: number; repeatedFirstExpiry: boolean; kindBadge: boolean }>(`(() => {
          const text = ${DETAIL_TEXT};
          const card = document.querySelector('${DETAIL} [data-slot="card"]');
          return {
            positive: text.includes('Reset credits (2)') && text.includes('2 available'),
            expiryCount: (text.match(/Full reset: expires/g) ?? []).length,
            repeatedFirstExpiry: (() => { const date = new Date(${JSON.stringify(RESET_ENDS_1)}).toLocaleString(undefined, { month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }); return text.indexOf(date) !== text.lastIndexOf(date); })(),
            kindBadge: [...(card?.querySelectorAll('[data-slot="badge"]') ?? [])].some(b => b.textContent?.trim() === 'Full'),
          };
        })()`);
        expect(state).toEqual({ positive: true, expiryCount: 2, repeatedFirstExpiry: false, kindBadge: true });

        // A known zero has no reset line and no heading: the account has no credit of any type.
        await openDetail("codex", "SYNTHETIC_FIXTURE-codex-zero");
        const zero = await page.eval<string>(DETAIL_TEXT);
        expect(zero).not.toContain("Reset credits");
        expect(zero).not.toContain("available");
        expect(zero).not.toContain("No reset credits");
        expect(zero).not.toContain("Last automatic reset");

        // A stale list stays, flagged. A host credit shows its expiry text.
        await openDetail("codex", "SYNTHETIC_FIXTURE-codex-stale");
        expect(await page.eval<string>(DETAIL_TEXT)).toContain("Reset status may be out of date.");
        await openDetail("codex", "SYNTHETIC_FIXTURE-codex-host-source");
        expect(await page.eval<string>(DETAIL_TEXT)).toContain("expires Dec 31, 8:00 PM");

        // The spend button is on the detail of an account that can spend, and only there.
        const buttons: Record<string, number> = {};
        for (const name of ["credit", "other-credit", "zero", "host-source", "stale", "cached", "unknown"]) {
          await openDetail("codex", `SYNTHETIC_FIXTURE-codex-${name}`);
          buttons[name] = await page.eval<number>(`document.querySelectorAll('${DETAIL} button[aria-label^="Use reset on"]').length`);
        }
        expect(buttons).toEqual({ credit: 1, "other-credit": 1, zero: 0, "host-source": 0, stale: 0, cached: 0, unknown: 0 });
        if (evidence) {
          await openDetail("codex", "SYNTHETIC_FIXTURE-codex-credit");
          await mkdir(evidence, { recursive: true });
          await writeFile(join(evidence, `${vp.width}-identities-codex-resets.png`), await page.screenshot());
        }
      } finally {
        await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      }
    }, 90_000);

    test("Codex reset confirmation cancels safely and reports one provider no-op request", async () => {
      await setViewport(vp.width, vp.height);
      const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
        source: `(${limitsAndSpendStub.toString()})(${JSON.stringify(LIMITS_ANSWERS)})`,
      });
      try {
        await openDetail("codex", "SYNTHETIC_FIXTURE-codex-credit");
        const resetButton = `${DETAIL} button[aria-label="Use reset on SYNTHETIC_FIXTURE-codex-credit"]`;
        await waitFor("eligible Codex reset button", 8_000, () => page.eval<boolean>(`!!document.querySelector(${JSON.stringify(resetButton)})`));
        await page.eval(`document.querySelector(${JSON.stringify(resetButton)}).scrollIntoView({ block: 'center' })`);
        await page.eval(`document.querySelector(${JSON.stringify(resetButton)}).click()`);
        await waitFor("Codex reset confirmation", 5_000, () => page.eval<boolean>(`!!document.querySelector('[role=alertdialog]')`));
        const prompt = await page.eval<string>(`document.querySelector('[role=alertdialog]')?.innerText ?? ''`);
        expect(prompt).toContain("Use a reset on SYNTHETIC_FIXTURE-codex-credit?");
        expect(prompt).toContain("one of 2 available reset credits");
        if (evidence) {
          await sleep(300);
          await mkdir(evidence, { recursive: true });
          await writeFile(join(evidence, `${vp.width}-codex-reset-confirmation-multi.png`), await page.screenshot());
        }
        await page.eval(`[...document.querySelectorAll('[role=alertdialog] button')].find(b => b.textContent.trim() === 'Cancel').click()`);
        await waitFor("cancelled Codex reset confirmation", 5_000, () => page.eval<boolean>(`!document.querySelector('[role=alertdialog]')`));
        expect(await page.eval<number>(`window.__aisCodexResetCalls.length`)).toBe(0);

        await page.eval(`document.querySelector(${JSON.stringify(resetButton)}).click()`);
        await waitFor("second Codex reset confirmation", 5_000, () => page.eval<boolean>(`!!document.querySelector('[role=alertdialog]')`));
        await page.eval(`[...document.querySelectorAll('[role=alertdialog] button')].find(b => b.textContent.trim() === 'Confirm use reset').click(); [...document.querySelectorAll('[role=alertdialog] button')].find(b => b.textContent.trim() === 'Confirm use reset')?.click()`);
        await waitFor("provider no-op feedback", 5_000, () => page.eval<boolean>(`!document.querySelector('[role=alertdialog]') && document.body.innerText.includes('No windows reset')`));
        expect(await page.eval<Array<{ path: string; method: string; body: string | null }>>(`window.__aisCodexResetCalls.map(({ path, method, body }) => ({ path, method, body }))`)).toEqual([
          { path: "/api/limits/codex/SYNTHETIC_FIXTURE-codex-credit/resets/use", method: "POST", body: expect.any(String) },
        ]);
        const requestBody = await page.eval<{ redeemRequestId: string }>(`JSON.parse(window.__aisCodexResetCalls[0].body)`);
        expect(requestBody.redeemRequestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
        expect(await page.eval<boolean>(`document.body.innerText.includes('Reset used')`)).toBe(false);
      } finally {
        await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      }
    }, 40_000);

    test("Codex reset applies fresh account usage and keeps pending usage honest", async () => {
      await setViewport(vp.width, vp.height);
      const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
        source: `(${limitsAndSpendStub.toString()})(${JSON.stringify(LIMITS_ANSWERS)})`,
      });
      try {
        await openDetail("codex", "SYNTHETIC_FIXTURE-codex-credit");
        const resetButton = `${DETAIL} button[aria-label="Use reset on SYNTHETIC_FIXTURE-codex-credit"]`;
        await waitFor("Codex reset button", 8_000, () => page.eval<boolean>(`!!document.querySelector(${JSON.stringify(resetButton)})`));
        await page.eval(`window.__aisCodexResetResult = 'reset'; window.__aisCodexReconciliation = {
          status: 'confirmed', usage: { toolName: 'codex', provider: 'openai',
            identity: { name: 'SYNTHETIC_FIXTURE-codex-credit' }, gatewayManaged: true,
            status: 'live', capturedAt: '2026-11-26T10:00:03.000Z', windows: [{ label: 'Week', category: 'week', usedPercent: 0 }] },
        }; document.querySelector(${JSON.stringify(resetButton)}).click()`);
        await waitFor("Codex reset prompt", 5_000, () => page.eval<boolean>(`!!document.querySelector('[role=alertdialog]')`));
        expect(await page.eval<string>(`document.querySelector('[role=alertdialog]').innerText`)).toContain("Console checks usage for this account.");
        await page.eval(`[...document.querySelectorAll('[role=alertdialog] button')].find(b => b.textContent.trim() === 'Confirm use reset').click()`);
        await waitFor("fresh Codex usage feedback", 5_000, () => page.eval<boolean>(`document.body.innerText.includes('Fresh usage read for this account.')`));
        expect(await page.eval<boolean>(`(document.querySelector('${DETAIL}')?.innerText ?? '').includes('0.0%')`)).toBe(true);
        expect(await page.eval<number>(`window.__aisCodexResetCalls.length`)).toBe(1);
        if (evidence) {
          await mkdir(evidence, { recursive: true });
          await writeFile(join(evidence, `${vp.width}-codex-reset-confirmed.png`), await page.screenshot());
        }

      } finally {
        await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      }
    }, 40_000);

    test("a new limits GET after reset cannot replace newer account data", async () => {
      await setViewport(vp.width, vp.height);
      const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
        source: `(${limitsAndSpendStub.toString()})(${JSON.stringify(LIMITS_ANSWERS)})`,
      });
      try {
        await openDetail("codex", "SYNTHETIC_FIXTURE-codex-credit");
        const resetButton = `${DETAIL} button[aria-label="Use reset on SYNTHETIC_FIXTURE-codex-credit"]`;
        await waitFor("Codex reset button", 8_000, () => page.eval<boolean>(`!!document.querySelector(${JSON.stringify(resetButton)})`));
        const older = { ...SYNTHETIC_LIMITS, results: SYNTHETIC_LIMITS.results.map((row) => row.toolName === "codex" && row.identity.name === "SYNTHETIC_FIXTURE-codex-credit" ? { ...row, capturedAt: "2026-11-26T09:00:00.000Z", windows: [{ label: "Week", category: "week", usedPercent: 100 }] } : row) };
        await page.eval(`window.__aisCodexResetResult = 'reset'; window.__aisCodexReconciliation = { status: 'confirmed', usage: {
          toolName: 'codex', provider: 'openai', identity: { name: 'SYNTHETIC_FIXTURE-codex-credit' }, gatewayManaged: true,
          status: 'live', capturedAt: '2026-11-26T10:00:00.000Z', windows: [{ label: 'Week', category: 'week', usedPercent: 0 }],
        }}; window.__aisLimitsQueue = [${JSON.stringify(older)}]; document.querySelector(${JSON.stringify(resetButton)}).click()`);
        await waitFor("Codex reset prompt", 5_000, () => page.eval<boolean>(`!!document.querySelector('[role=alertdialog]')`));
        await page.eval(`[...document.querySelectorAll('[role=alertdialog] button')].find(b => b.textContent.trim() === 'Confirm use reset').click()`);
        await waitFor("new post-reset limits GET", 8_000, () => page.eval<boolean>(`window.__aisLimitsCalls.length > 1`));
        await new Promise((resolve) => setTimeout(resolve, 250));
        expect(await page.eval<boolean>(`(document.querySelector('${DETAIL}')?.innerText ?? '').includes('0.0%')`)).toBe(true);
        expect(await page.eval<number>(`window.__aisCodexResetCalls.length`)).toBe(1);
      } finally {
        await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      }
    }, 40_000);

    test("pending reset reaches zero through read-only GET rechecks", async () => {
      await setViewport(vp.width, vp.height);
      const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
        source: `(${limitsAndSpendStub.toString()})(${JSON.stringify(LIMITS_ANSWERS)})`,
      });
      try {
        await openDetail("codex", "SYNTHETIC_FIXTURE-codex-credit");
        const resetButton = `${DETAIL} button[aria-label="Use reset on SYNTHETIC_FIXTURE-codex-credit"]`;
        await waitFor("Codex reset button", 8_000, () => page.eval<boolean>(`!!document.querySelector(${JSON.stringify(resetButton)})`));
        const stale = { ...SYNTHETIC_LIMITS, results: [SYNTHETIC_LIMITS.results.find((row) => row.toolName === "codex" && row.identity.name === "SYNTHETIC_FIXTURE-codex-credit")!].map((row) => ({ ...row, capturedAt: "2026-11-26T10:00:01.000Z", manualReset: { ...row.manualReset, availableCount: 1 } })) };
        const fresh = { ...SYNTHETIC_LIMITS, results: [SYNTHETIC_LIMITS.results.find((row) => row.toolName === "codex" && row.identity.name === "SYNTHETIC_FIXTURE-codex-credit")!].map((row) => ({ ...row, capturedAt: "2026-11-26T10:00:03.000Z", windows: [{ label: "Week", category: "week", usedPercent: 0 }], manualReset: { ...row.manualReset, availableCount: 1 } })) };
        await page.eval(`window.__aisCodexResetResult = 'reset'; window.__aisCodexReconciliation = { status: 'pending' };
          window.__aisLimitsQueue = [${JSON.stringify(stale)}, ${JSON.stringify(fresh)}]; document.querySelector(${JSON.stringify(resetButton)}).click()`);
        await waitFor("Codex reset prompt", 5_000, () => page.eval<boolean>(`!!document.querySelector('[role=alertdialog]')`));
        await page.eval(`[...document.querySelectorAll('[role=alertdialog] button')].find(b => b.textContent.trim() === 'Confirm use reset').click()`);
        await waitFor("read-only Codex reconciliation", 8_000, () => page.eval<boolean>(`(document.querySelector('${DETAIL}')?.innerText ?? '').includes('1 available') && (document.querySelector('${DETAIL}')?.innerText ?? '').includes('0.0%')`));
        expect(await page.eval<number>(`window.__aisCodexResetCalls.length`)).toBe(1);
        expect(await page.eval<boolean>(`window.__aisLimitsCalls.some(q => q.includes('freshCodex=SYNTHETIC_FIXTURE-codex-credit'))`)).toBe(true);
        expect(await page.eval<boolean>(`window.__aisLimitsCalls.some(q => q.includes('tool=codex') && q.includes('identity=SYNTHETIC_FIXTURE-codex-credit'))`)).toBe(true);
        expect(await page.eval<boolean>(`(document.querySelector('${DETAIL}')?.innerText ?? '').includes('1 available')`)).toBe(true);
        // The other accounts stay in the list: a partial limits answer must not drop them.
        await closeDetail();
        expect(await page.eval<boolean>(`document.querySelector('main').innerText.includes('SYNTHETIC_FIXTURE-codex-other-credit')`)).toBe(true);
      } finally {
        await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      }
    }, 40_000);

    test("Codex reset keeps last-known usage when reconciliation is pending", async () => {
      await setViewport(vp.width, vp.height);
      const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
        source: `(${limitsAndSpendStub.toString()})(${JSON.stringify(LIMITS_ANSWERS)})`,
      });
      try {
        await openDetail("codex", "SYNTHETIC_FIXTURE-codex-credit");
        const resetButton = `${DETAIL} button[aria-label="Use reset on SYNTHETIC_FIXTURE-codex-credit"]`;
        await waitFor("Codex reset button", 8_000, () => page.eval<boolean>(`!!document.querySelector(${JSON.stringify(resetButton)})`));
        await page.eval(`window.__aisCodexResetResult = 'reset'; window.__aisCodexReconciliation = { status: 'pending' }; document.querySelector(${JSON.stringify(resetButton)}).click()`);
        await waitFor("Codex reset prompt", 5_000, () => page.eval<boolean>(`!!document.querySelector('[role=alertdialog]')`));
        await page.eval(`[...document.querySelectorAll('[role=alertdialog] button')].find(b => b.textContent.trim() === 'Confirm use reset').click()`);
        await waitFor("pending Codex usage feedback", 5_000, () => page.eval<boolean>(`document.body.innerText.includes('Limits keeps the last-known reading.')`));
        expect(await page.eval<boolean>(`(document.querySelector('${DETAIL}')?.innerText ?? '').includes('70.0%')`)).toBe(true);
        expect(await page.eval<number>(`window.__aisCodexResetCalls.length`)).toBe(1);
        expect(await page.eval<boolean>(`!!document.querySelector(${JSON.stringify(resetButton)})`)).toBe(false);
        if (evidence) {
          await mkdir(evidence, { recursive: true });
          await writeFile(join(evidence, `${vp.width}-codex-reset-pending.png`), await page.screenshot());
        }
      } finally {
        await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      }
    }, 40_000);

    test("Codex reset provider refusal stays visible and does not retry", async () => {
      await setViewport(vp.width, vp.height);
      const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
        source: `(${limitsAndSpendStub.toString()})(${JSON.stringify(LIMITS_ANSWERS)})`,
      });
      try {
        await openDetail("codex", "SYNTHETIC_FIXTURE-codex-credit");
        await page.eval(`window.__aisCodexResetStatus = 409`);
        const resetButton = `${DETAIL} button[aria-label="Use reset on SYNTHETIC_FIXTURE-codex-credit"]`;
        await waitFor("eligible Codex reset button", 8_000, () => page.eval<boolean>(`!!document.querySelector(${JSON.stringify(resetButton)})`));
        await page.eval(`document.querySelector(${JSON.stringify(resetButton)}).click()`);
        await waitFor("Codex reset confirmation", 5_000, () => page.eval<boolean>(`!!document.querySelector('[role=alertdialog]')`));
        await page.eval(`[...document.querySelectorAll('[role=alertdialog] button')].find(b => b.textContent.trim() === 'Confirm use reset').click()`);
        await waitFor("Codex refusal feedback", 5_000, () => page.eval<boolean>(`!!document.querySelector('[role=alertdialog] [role=alert]')`));
        expect(await page.eval<string>(`document.querySelector('[role=alertdialog] [role=alert]')?.textContent ?? ''`)).toContain("Codex refused reset");
        await sleep(300);
        expect(await page.eval<number>(`window.__aisCodexResetCalls.length`)).toBe(1);
      } finally {
        await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      }
    }, 40_000);

    // Pool cards: one reset line for each member of the pool.
    test("/identities?view=pools keeps each pool reset countdown in full", async () => {
      await checkLimitsCards(vp.width, vp.height, "/identities?view=pools", { lines: 0, notes: 0, plans: 0, poolLines: 2, wrappedAtLeast: 0 });
    }, 40_000);

    test("the New identity dialog fits the viewport", async () => {
      await setViewport(vp.width, vp.height);
      await open("/identities");
      // The button is off until the registries have loaded.
      await waitFor("the New identity button", 8_000, () => page.eval<boolean>(`[...document.querySelectorAll('main button')].some(b => b.textContent.trim() === 'New identity' && !b.disabled)`));
      await page.eval(`[...document.querySelectorAll('main button')].find(b => b.textContent.trim() === 'New identity').click()`);
      await waitFor("dialog", 5_000, () => page.eval<boolean>(`!!document.querySelector('[role=dialog]')`));
      await sleep(400); // open animation
      const r = await page.eval<{ left: number; right: number; top: number; bottom: number; vw: number; vh: number; scrollWidth: number }>(
        `(() => { const { left, right, top, bottom } = document.querySelector('[role=dialog]').getBoundingClientRect(); return { left, right, top, bottom, vw: innerWidth, vh: innerHeight, scrollWidth: document.documentElement.scrollWidth }; })()`);
      expect(r.left).toBeGreaterThanOrEqual(0);
      expect(r.right).toBeLessThanOrEqual(r.vw);
      expect(r.top).toBeGreaterThanOrEqual(0);
      expect(r.bottom).toBeLessThanOrEqual(r.vh);
      expect(r.scrollWidth).toBeLessThanOrEqual(r.vw);
      if (evidence) await writeFile(join(evidence, `${vp.width}-identity-dialog.png`), await page.screenshot());
    }, 40_000);

    test("the menu button opens the navigation; Escape and a link close it", async () => {
      await setViewport(vp.width, vp.height);
      await open("/");
      const q = (s: string) => `document.querySelector(${JSON.stringify(s)})`;
      // Sidebar is not reachable on a narrow screen, so the button is the only way in.
      expect(await page.eval<boolean>(`getComputedStyle(${q("aside")}).display === 'none'`)).toBe(true);
      const button = `[aria-label="Open navigation menu"]`;
      expect(await page.eval<boolean>(`!!${q(button)} && ${q(button)}.getBoundingClientRect().width > 0`)).toBe(true);

      await page.eval(`${q(button)}.click()`);
      await waitFor("nav dialog", 5_000, () => page.eval<boolean>(`!!${q('[role=dialog] nav[aria-label=Main]')}`));
      // Limits and Auth are gone from the navigation: their content is on the Identities page.
      expect(await page.eval<number>(`document.querySelectorAll('[role=dialog] nav a').length`)).toBe(13);
      expect(await page.eval<string>(`${q(button)}.getAttribute('aria-expanded')`)).toBe("true");

      await page.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await page.send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
      await waitFor("nav closed by Escape", 5_000, () => page.eval<boolean>(`!${q("[role=dialog]")}`));
      expect(await page.eval<boolean>(`document.activeElement === ${q(button)}`)).toBe(true); // focus returns to the button

      await page.eval(`${q(button)}.click()`);
      await waitFor("nav reopened", 5_000, () => page.eval<boolean>(`!!${q('[role=dialog] nav[aria-label=Main]')}`));
      await page.eval(`[...document.querySelectorAll('[role=dialog] nav a')].find(a => a.textContent.trim() === 'Identities').click()`);
      await waitFor("nav closed by navigation", 5_000, () => page.eval<boolean>(`!${q("[role=dialog]")}`));
      expect(await page.eval<string>(`location.pathname`)).toBe("/identities");
      if (evidence) {
        await page.eval(`${q(button)}.click()`);
        await sleep(400);
        await writeFile(join(evidence, `${vp.width}-menu-open.png`), await page.screenshot());
      }
    }, 40_000);
  });
}

function scrollToResetCard(): boolean {
  const card = document.querySelector<HTMLElement>("[data-slot=account-detail] [data-slot=card]");
  if (!card) return false;
  card.scrollIntoView({ block: "center" });
  return true;
}

async function captureResetCard(width: number, height: number, provider: "claude" | "codex", identity: string) {
  await setViewport(width, height);
  const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
    source: `(${limitsStub.toString()})(${JSON.stringify(LIMITS_ANSWERS)})`,
  });
  try {
    await openDetail(provider, identity);
    await waitFor(`${provider} reset card`, 8_000, () => page.eval<boolean>(`(${scrollToResetCard.toString()})()`));
    if (evidence) {
      await mkdir(evidence, { recursive: true });
      await writeFile(join(evidence, `${width}-${provider}-reset-card.png`), await page.screenshot());
    }
    await page.eval(`(() => {
      const card = document.querySelector('${DETAIL} [data-slot=card]');
      card?.querySelector('button[aria-label^="Use reset on"], button:not([aria-label])')?.click();
    })()`);
    await waitFor(`${provider} reset confirmation`, 5_000, () => page.eval<boolean>(`!!document.querySelector('[role=alertdialog]')`));
    const result = await page.eval<{ heading: string; headingStyle: string; actionClass: string; actions: number; expiryRows: number; confirmationOrder: string[]; confirmationActionClass: string }>(`(() => {
      const card = document.querySelector('${DETAIL} [data-slot=card]');
      const heading = [...(card?.querySelectorAll('*') ?? [])].find(el => el.classList.contains('font-medium') && el.textContent?.trim().startsWith('Reset credits'));
      const action = card?.querySelector('button[aria-label^="Use reset on"], button:not([aria-label])');
      const dialog = document.querySelector('[role=alertdialog]');
      return {
        heading: heading?.textContent?.trim() ?? '',
        headingStyle: heading ? getComputedStyle(heading).fontSize + '/' + getComputedStyle(heading).fontWeight : '',
        actionClass: action?.className ?? '',
        actions: card?.querySelectorAll('button[aria-label^="Use reset on"]').length ?? 0,
        expiryRows: [...(card?.querySelectorAll('.text-muted-foreground') ?? [])].filter(el => /expires|expired/.test(el.textContent ?? '')).length,
        confirmationOrder: [...(dialog?.querySelectorAll('button') ?? [])].map(button => button.textContent?.trim() ?? ''),
        confirmationActionClass: dialog?.querySelector('[data-slot="alert-dialog-action"]')?.className ?? '',
      };
    })()`);
    await page.eval(`Array.from(document.querySelectorAll('[role=alertdialog] button')).find(button => button.textContent?.trim() === 'Cancel')?.click()`);
    await waitFor(`${provider} confirmation closed`, 5_000, () => page.eval<boolean>(`!document.querySelector('[role=alertdialog]')`));
    return result;
  } finally {
    await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  }
}

// The desktop grid. The countdown was cut off here, and a long plan badge covered the status badge.
describe("1280x900", () => {
  test("Anthropic and OpenAI reset controls match on desktop", async () => {
    const anthropic = await captureResetCard(1280, 900, "claude", "SYNTHETIC_FIXTURE-long-plan");
    const openai = await captureResetCard(1280, 900, "codex", "SYNTHETIC_FIXTURE-codex-credit");
    expect(openai.headingStyle).toBe(anthropic.headingStyle);
    expect(openai.actionClass).toBe(anthropic.actionClass);
    expect(openai.confirmationOrder).toEqual(["Cancel", "Confirm use reset"]);
    expect(anthropic.confirmationOrder).toEqual(["Cancel", "Use reset"]);
    expect(openai.confirmationActionClass).toBe(anthropic.confirmationActionClass);
    expect(openai.actions).toBe(1);
    expect(openai.expiryRows).toBe(2);
  }, 40_000);

  // Each card of the grid is narrow, so the compact countdown must stay whole here. The full lines are in the side sheet.
  test("/identities?provider=claude shows compact cards with every reset countdown in full", async () => {
    await setViewport(1280, 900);
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: `(${limitsStub.toString()})(${JSON.stringify(LIMITS_ANSWERS)})`,
    });
    try {
      await open("/identities?provider=claude");
      await waitFor("compact windows", 10_000, () => page.eval<boolean>(`document.querySelectorAll('main [data-key^="claude/SYNTHETIC_FIXTURE-"] [data-slot=compact-window]').length >= 4`));
      await sleep(300);
      const m = await page.eval<ReturnType<typeof compactCheck>>(`(${compactCheck.toString()})("claude/SYNTHETIC_FIXTURE-")`);
      expect(m.problems, JSON.stringify({ ...m, text: undefined })).toEqual([]);
      expect(m.windows).toBe(4);
      expect(m.summaries["claude/SYNTHETIC_FIXTURE-long-plan"]).toContain("Reset credits (2)");
      expect(m.summaries["claude/SYNTHETIC_FIXTURE-long-plan"]).toMatch(/expires|expired/);
      expect(m.summaries["claude/SYNTHETIC_FIXTURE-long-plan"]).toContain("Use reset");
      expect(m.summaries["claude/SYNTHETIC_FIXTURE-short-plan"]).toBeNull();
      if (evidence) {
        await mkdir(evidence, { recursive: true });
        await writeFile(join(evidence, "1280-identities-claude-compact.png"), await page.screenshot());
      }
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  }, 40_000);

  test("the side sheet of a claude account keeps each reset countdown in full", async () => {
    await checkLimitsCards(1280, 900, "/identities/claude/SYNTHETIC_FIXTURE-long-plan", { lines: 3, notes: 1, plans: 1, poolLines: 0, wrappedAtLeast: 0 });
  }, 40_000);

  test("Codex reset control renders beside credits on desktop", async () => {
    await setViewport(1280, 900);
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: `(${limitsAndSpendStub.toString()})(${JSON.stringify(LIMITS_ANSWERS)})`,
    });
    try {
      await openDetail("codex", "SYNTHETIC_FIXTURE-codex-credit");
      const resetButton = `${DETAIL} button[aria-label="Use reset on SYNTHETIC_FIXTURE-codex-credit"]`;
      await waitFor("eligible desktop Codex reset button", 8_000, () => page.eval<boolean>(`!!document.querySelector(${JSON.stringify(resetButton)})`));
      expect(await page.eval<number>(`document.querySelectorAll('${DETAIL} button[aria-label^="Use reset on"]').length`)).toBe(1);
      if (evidence) {
        await mkdir(evidence, { recursive: true });
        await writeFile(join(evidence, "1280-codex-reset-limits-multi.png"), await page.screenshot());
      }
      await page.eval(`window.__aisCodexResetResult = 'reset'; window.__aisCodexReconciliation = {
        status: 'confirmed',
        usage: { toolName: 'codex', provider: 'openai',
          identity: { name: 'SYNTHETIC_FIXTURE-codex-credit' }, gatewayManaged: true,
          status: 'live', capturedAt: '2026-11-26T10:00:03.000Z', windows: [{ label: 'Week', category: 'week', usedPercent: 0 }] },
      }; document.querySelector(${JSON.stringify(resetButton)}).click()`);
      await waitFor("desktop confirmation", 5_000, () => page.eval<boolean>(`!!document.querySelector('[role=alertdialog]')`));
      await page.eval(`[...document.querySelectorAll('[role=alertdialog] button')].find(b => b.textContent.trim() === 'Confirm use reset').click()`);
      await waitFor("confirmed reset without a window count", 5_000, () => page.eval<boolean>(`document.body.innerText.includes('OpenAI confirmed the reset for SYNTHETIC_FIXTURE-codex-credit.')`));
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  }, 40_000);

  test("Codex limits refresh per card and per provider, and a cached card keeps its reset button and shows why", async () => {
    await setViewport(1280, 900);
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: `(${limitsAndSpendStub.toString()})(${JSON.stringify(LIMITS_ANSWERS)})`,
    });
    try {
      await open("/identities?provider=codex");
      const resetButton = `${DETAIL} button[aria-label="Use reset on SYNTHETIC_FIXTURE-codex-credit"]`;
      await waitFor("OpenAI cards", 8_000, () => page.eval<boolean>(`!!document.querySelector('main [data-key="codex/SYNTHETIC_FIXTURE-codex-credit"] [data-slot=reset-credits]')`));
      // Each synthetic account has one card with one refresh button. The registry accounts of the daemon have cards too.
      const cards = await page.eval<number>(`[...document.querySelectorAll('main [data-slot="card"][data-key^="codex/SYNTHETIC_FIXTURE-"]')].filter(card => card.querySelectorAll('button[aria-label^="Refresh SYNTHETIC_FIXTURE-"]').length === 1).length`);
      expect(cards).toBeGreaterThanOrEqual(8);
      expect(await page.eval<number>(`document.querySelectorAll('main button[aria-label^="Refresh SYNTHETIC_FIXTURE-"]').length`)).toBe(cards);
      expect(await page.eval<number>(`document.querySelectorAll('main button[aria-label="Refresh all codex limits"]').length`)).toBe(1);
      // The refresh answers a cached reading with the reason, as the gateway does when the provider read fails: the last known reset
      // credits come back marked stale (`{ availableCount, stale: true }`), never absent. The reset button stays.
      const row = SYNTHETIC_LIMITS.results.find((r) => r.toolName === "codex" && r.identity.name === "SYNTHETIC_FIXTURE-codex-credit")!;
      const refreshed = { ...SYNTHETIC_LIMITS, results: [{ ...row, status: "cached", error: "OpenAI rejected this Codex login (SYNTHETIC_FIXTURE). Sign in again.", manualReset: { availableCount: row.manualReset!.availableCount, stale: true } }] };
      await page.eval(`window.__aisLimitsQueue = [${JSON.stringify(refreshed)}]; document.querySelector('main button[aria-label="Refresh SYNTHETIC_FIXTURE-codex-credit"]').click()`);
      // The list says "Cached". The reason and the reset button are on the detail, opened from the card.
      await waitFor("the refreshed card", 8_000, () => page.eval<boolean>(`document.querySelector('main [data-key="codex/SYNTHETIC_FIXTURE-codex-credit"]').innerText.includes('Cached')`));
      await page.eval(`document.querySelector('main [data-key="codex/SYNTHETIC_FIXTURE-codex-credit"] a[title="SYNTHETIC_FIXTURE-codex-credit"]').click()`);
      await waitFor("the detail", 8_000, () => page.eval<boolean>(`${DETAIL_TEXT}.includes('OpenAI rejected this Codex login (SYNTHETIC_FIXTURE)')`));
      expect(await page.eval<boolean>(`window.__aisLimitsCalls.some(q => q.includes('refresh=1') && q.includes('tool=codex') && q.includes('identity=SYNTHETIC_FIXTURE-codex-credit'))`)).toBe(true);
      expect(await page.eval<boolean>(`!!document.querySelector(${JSON.stringify(resetButton)})`)).toBe(true);
      expect(await page.eval<boolean>(`${DETAIL_TEXT}.includes('Cached')`)).toBe(true);
      await closeDetail();
      // The tab button asks once for the whole tool.
      await page.eval(`window.__aisLimitsCalls.length = 0; document.querySelector('main button[aria-label="Refresh all codex limits"]').click()`);
      await waitFor("the tab refresh request", 8_000, () => page.eval<boolean>(`window.__aisLimitsCalls.some(q => q.includes('refresh=1') && q.includes('tool=codex') && !q.includes('identity='))`));
      if (evidence) {
        await mkdir(evidence, { recursive: true });
        await writeFile(join(evidence, "1280-identities-codex-refresh.png"), await page.screenshot());
      }
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  }, 40_000);

  test("/identities?view=pools keeps each pool reset countdown in full", async () => {
    await checkLimitsCards(1280, 900, "/identities?view=pools", { lines: 0, notes: 0, plans: 0, poolLines: 2, wrappedAtLeast: 0 });
  }, 40_000);
});

// The Identities page header holds the updated label and two buttons: it must wrap, not overflow, at every width.
for (const viewport of [{ width: 360, height: 740 }, { width: 1280, height: 900 }]) {
  test(`/identities has no horizontal page overflow at ${viewport.width}px`, async () => {
    await setViewport(viewport.width, viewport.height);
    await open("/identities");
    await sleep(500);
    const m = await page.eval<{ scrollWidth: number; clientWidth: number; bodyScrollWidth: number; offenders: string[] }>(MEASURE);
    const detail = `/identities: scrollWidth ${m.scrollWidth} > clientWidth ${m.clientWidth}\n${m.offenders.join("\n")}`;
    expect(m.scrollWidth <= m.clientWidth, detail).toBe(true);
    expect(m.bodyScrollWidth <= m.clientWidth, detail).toBe(true);
  }, 40_000);
}

for (const viewport of [{ width: 360, height: 740 }, { width: 1280, height: 900 }]) {
  test(`automatic reset controls for every provider at ${viewport.width}px`, async () => {
    await setViewport(viewport.width, viewport.height);
    const codexPool = "fixture-auto-codex-pool";
    const claudePool = "claude-fixture-auto-pool";
    const unknown = "SYNTHETIC_FIXTURE-codex-unknown";
    const stale = "SYNTHETIC_FIXTURE-codex-stale";
    const zero = "SYNTHETIC_FIXTURE-codex-zero";
    const positive = "SYNTHETIC_FIXTURE-codex-credit";
    const claudeMember = "SYNTHETIC_FIXTURE-long-plan";
    const missing = "fixture-missing-limit-row";
    const limitPoolOnly = "fixture-pool-without-usage";
    const lastClaim = {
      pool: codexPool, identity: unknown, status: "unknown" as const,
      startedAt: "2026-11-27T08:00:00.000Z", creditExpiresAt: "2026-12-01T08:00:00.000Z",
    };
    const claudeClaim = { pool: claudePool, identity: claudeMember, status: "reset" as const, startedAt: "2026-11-27T09:00:00.000Z" };
    const settings: Extract<AutoResetResponse, { configured: true }> = {
      configured: true,
      providers: [
        {
          provider: "codex", supported: true, memberClaims: { [unknown]: lastClaim },
          pools: [{ name: codexPool, members: [unknown, stale, zero, positive], enabled: false, lastClaim }, { name: limitPoolOnly, members: [missing], enabled: false }],
        },
        { provider: "claude", supported: true, memberClaims: { [claudeMember]: claudeClaim }, pools: [{ name: claudePool, members: [claudeMember], enabled: true, lastClaim: claudeClaim }] },
        { provider: "kimi", supported: false, reason: "This provider has no reset credit or grant API." },
      ],
    };
    const kimiRow = {
      toolName: "kimi", provider: "kimi", identity: { name: "SYNTHETIC_FIXTURE-kimi", ...SYNTHETIC_IDENTITY },
      status: "live", windows: [{ label: "Week", category: "week", usedPercent: 10, resetsAtMs: RESET_AT }],
    } as const;
    const poolData: PoolsUsageResponse = {
      ...SYNTHETIC_POOLS,
      pools: [
        { tool: "codex", name: codexPool, members: settings.providers[0]!.supported ? settings.providers[0].pools[0]!.members.map((name) => ({ name, allowed: true })) : [] },
        { tool: "claude", name: claudePool, members: [{ name: claudeMember, allowed: true }] },
        { tool: "kimi", name: "fixture-kimi-pool", members: [{ name: "SYNTHETIC_FIXTURE-kimi", allowed: true }] },
      ],
    };
    const answers = { ...LIMITS_ANSWERS, "/api/limits": { ...SYNTHETIC_LIMITS, results: [...SYNTHETIC_LIMITS.results, kimiRow] }, "/api/pools/usage": poolData };
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: `(${limitsAndSpendStub.toString()})(${JSON.stringify(answers)});
        (${autoResetSettingsStub.toString()})(${JSON.stringify(settings)})`,
    });
    const selector = (provider: string, name: string, enable = true) =>
      `button[aria-label="${enable ? "Enable" : "Disable"} automatic resets for ${provider} pool ${name}"]`;
    const anyIdentityControl = `button[aria-label*="automatic resets for identity"], button[aria-label*="automatic resets for codex ${unknown}"]`;
    const click = (query: string) => page.eval(`document.querySelector(${JSON.stringify(query)}).click()`);
    const waitForButton = (query: string) => waitFor(query, 8_000, () => page.eval<boolean>(`!!document.querySelector(${JSON.stringify(query)})`));
    const waitForText = (text: string) => waitFor(text, 8_000, () => page.eval<boolean>(`document.querySelector('main').innerText.includes(${JSON.stringify(text)})`));
    const confirm = () => page.eval(`[...document.querySelectorAll('[role=alertdialog] button')].find(b => b.textContent === 'Enable automatic resets').click()`);
    const waitForDialog = () => waitFor("automatic reset confirmation", 5_000, () => page.eval<boolean>(`!!document.querySelector('[role=alertdialog]')`));
    const checkWidth = async () => {
      const m = await page.eval<{ scrollWidth: number; clientWidth: number; bodyScrollWidth: number; offenders: string[] }>(MEASURE);
      expect(m.scrollWidth, m.offenders.join("\n")).toBeLessThanOrEqual(m.clientWidth);
      expect(m.bodyScrollWidth, m.offenders.join("\n")).toBeLessThanOrEqual(m.clientWidth);
    };
    const capture = async (label: string, target: string) => {
      if (!evidence) return;
      await mkdir(evidence, { recursive: true });
      await page.eval(`document.querySelector(${JSON.stringify(target)}).scrollIntoView({block:'center'})`);
      await writeFile(join(evidence, `${viewport.width}-auto-reset-${label}-verified.png`), await page.screenshot());
    };
    try {
      // Only an account whose pool made a claim shows it on its compact card. Accounts without one stay clean.
      await open("/identities?provider=codex");
      await waitForButton(selector("codex", codexPool));
      expect(await page.eval<boolean>(`document.querySelector('main [data-key="codex/${unknown}"]')?.innerText.includes('Last automatic reset: unknown') ?? false`)).toBe(true);
      for (const name of [stale, zero, positive]) {
        expect(await page.eval<boolean>(`document.querySelector('main [data-key="codex/${name}"]')?.innerText.includes('Last automatic reset') ?? false`), name).toBe(false);
      }
      expect(await page.eval<boolean>(`!!document.querySelector(${JSON.stringify(anyIdentityControl)})`)).toBe(false);
      expect(await page.eval<boolean>(`!!document.querySelector('main [data-slot=card] button[aria-label*="automatic resets for"]')`)).toBe(false);
      expect(await page.eval<boolean>(`!!document.querySelector('main [data-slot=pool-group] ${selector("codex", codexPool)}')`)).toBe(true);
      expect(await page.eval<boolean>(`!!document.querySelector('main button[aria-label="Use reset on ${positive}"]')`)).toBe(true);
      await checkWidth();

      // An account whose pool made a claim shows it on its detail. It has no on or off control.
      await openDetail("codex", unknown);
      await waitFor("the claim", 8_000, () => page.eval<boolean>(`${DETAIL_TEXT}.includes('Last automatic reset: unknown')`));
      expect(await page.eval<string>(DETAIL_TEXT)).toContain("Credit expiry");
      expect(await page.eval<boolean>(`!!document.querySelector('${DETAIL} button[aria-label*="automatic resets for"]')`)).toBe(false);
      await checkWidth();
      await capture("codex-account", `${DETAIL} [data-slot=card]`);
      // An account that never had a claim shows no claim line, not "None".
      for (const name of [stale, zero, positive]) {
        await openDetail("codex", name);
        expect(await page.eval<string>(DETAIL_TEXT), name).not.toContain("Last automatic reset");
      }
      expect(await page.eval<boolean>(`!!document.querySelector('${DETAIL} button[aria-label="Use reset on ${positive}"]')`)).toBe(true);

      await openDetail("claude", claudeMember);
      await waitFor("the claim", 8_000, () => page.eval<boolean>(`${DETAIL_TEXT}.includes('Last automatic reset: reset')`));
      expect(await page.eval<boolean>(`!!document.querySelector('${DETAIL} button[aria-label*="automatic resets for"]')`)).toBe(false);
      await checkWidth();

      // A provider without a reset API shows no reset line at all (owner rule: no line for a type the provider lacks).
      await open("/identities?provider=kimi");
      await waitFor("kimi section", 8_000, () => page.eval<boolean>(`!!document.querySelector('[data-slot="provider-section"][aria-label="kimi"]')`));
      expect(await page.eval<boolean>(`!!document.querySelector('[data-testid="auto-reset-unsupported-kimi"]')`)).toBe(false);
      expect(await page.eval<boolean>(`document.body.innerText.includes('Automatic reset: not supported')`)).toBe(false);
      expect(await page.eval<boolean>(`!!document.querySelector('button[aria-label*="automatic resets for"]')`)).toBe(false);
      await checkWidth();

      // Pools carry the control. Every supported provider has one.
      await open("/identities?view=pools");
      await waitForButton(selector("codex", codexPool));
      await waitForButton(selector("codex", limitPoolOnly));
      await waitForButton(selector("claude", claudePool, false));
      expect(await page.eval<boolean>(`!!document.querySelector('[data-testid="auto-reset-unsupported-kimi"]')`)).toBe(false);
      await checkWidth();
      await capture("claude-fixture-pool", selector("claude", claudePool, false));
      await click(selector("codex", codexPool));
      await waitForDialog();
      await page.eval(`[...document.querySelectorAll('[role=alertdialog] button')].find(b => b.textContent === 'Cancel').click()`);
      expect(await page.eval<number>(`window.__aisAutoResetSettingsCalls.length`)).toBe(0);
      await click(selector("codex", codexPool));
      await waitForDialog();
      await confirm();
      await waitForButton(selector("codex", codexPool, false));
      await capture("codex-pool", selector("codex", codexPool, false));
      await click(selector("claude", claudePool, false));
      await waitForButton(selector("claude", claudePool));
      expect(await page.eval<unknown[]>(`window.__aisAutoResetSettingsCalls`)).toEqual([
        { provider: "codex", scope: "pool", name: codexPool, enabled: true, csrf: "1" },
        { provider: "claude", scope: "pool", name: claudePool, enabled: false, csrf: "1" },
      ]);
      expect(await page.eval<number>(`window.__aisCodexResetCalls.length`)).toBe(0);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  }, 60_000);
}

/** Browser-side fixtures for the REST replies and a controllable streaming connection. */
function consoleEventsStub(answers: Record<string, unknown>): void {
  const real = window.fetch.bind(window);
  const calls: Record<string, number> = {};
  const streamAuth: Array<string | null> = [];
  const mutations: string[] = [];
  const encoder = new TextEncoder();
  const ready = () => send("ready", {});
  let stream: ReadableStreamDefaultController<Uint8Array> | undefined;
  function send(event: string, data: unknown) {
    if (!stream) throw new Error("No synthetic event stream");
    stream.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
  }
  function drop() {
    const current = stream;
    stream = undefined;
    current?.error(new Error("Synthetic disconnection"));
  }
  localStorage.setItem("ais_console_token", "SYNTHETIC_FIXTURE_e2e_token");
  Object.assign(window, { __aisLive: { answers, calls, streamAuth, mutations, ready, send, drop } });
  const stub = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const { origin, pathname } = new URL(raw, location.href);
    if (origin !== location.origin || !pathname.startsWith("/api/")) return real(input, init);
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      mutations.push(`${method} ${pathname}`);
      return Response.json({ error: "Fixture is read-only" }, { status: 405 });
    }
    calls[pathname] = (calls[pathname] ?? 0) + 1;
    if (pathname === "/api/events") {
      streamAuth.push(new Headers(init?.headers).get("Authorization"));
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          stream = controller;
          init?.signal?.addEventListener("abort", () => { if (stream === controller) drop(); }, { once: true });
        },
      }), { headers: { "content-type": "text/event-stream" } });
    }
    return Object.hasOwn(answers, pathname)
      ? Response.json(answers[pathname])
      : Response.json({ error: "No fixture for this read" }, { status: 404 });
  };
  window.fetch = Object.assign(stub, { preconnect: window.fetch.preconnect });
}

for (const viewport of [{ width: 360, height: 740 }, { width: 1280, height: 900 }]) {
  test(`Console live updates keep visible cards stable at ${viewport.width}px`, async () => {
    await setViewport(viewport.width, viewport.height);
    await page.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] });
    const identity = { name: "fixture-codex", label: "Fixture Codex", configDir: "synthetic" };
    const pool = "fixture-pool";
    const initial: LimitsResponse = {
      cached: false,
      fetchedAt: "2026-11-27T08:00:00.000Z",
      results: [{
        ...SYNTHETIC_LIMITS.results[2]!,
        identity,
        capturedAt: "2026-11-27T08:00:00.000Z",
        manualReset: { availableCount: 2, label: "Full reset" },
      }],
    };
    const claim = { pool, identity: identity.name, startedAt: "2026-11-27T08:00:00.000Z", status: "pending" as const };
    const settings: AutoResetResponse = {
      configured: true,
      providers: [{
        provider: "codex", supported: true, memberClaims: { [identity.name]: claim },
        pools: [{ name: pool, enabled: false, members: [identity.name], lastClaim: claim }],
      }],
    };
    const usage: UsageResponse = {
      generatedAt: initial.fetchedAt,
      results: [{
        identity, provider: "openai", sourceTool: "codex",
        report: { entries: [], totalInput: 20, totalOutput: 10, totalCacheRead: 0, totalCacheWrite: 0, totalMessages: 1, totalCost: 0 },
      }],
    };
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: `(${consoleEventsStub.toString()})(${JSON.stringify({
        "/api/limits": initial,
        "/api/pools/usage": { ...SYNTHETIC_POOLS, pools: [] },
        "/api/limits/auto-reset": settings,
        "/api/usage": usage,
        // The Identities page also reads the registries and the login state. They stay the same during the test.
        "/api/identities": { registries: [{ toolName: "codex", path: "synthetic", identities: [{ ...identity, configDirExists: true, effectiveColour: "#22c55e" }] }] },
        "/api/auth": { entries: [] },
        "/api/auth/refresh": { results: [], rows: [], gateway: { state: "ok" } },
        "/api/status": { ok: true, version: "fixture", aisHome: "synthetic" },
      })})`,
    });
    const help = "header [title='Updating live data']";
    const waitText = (value: string) => waitFor(value, 5_000, () => page.eval<boolean>(`document.querySelector('main').innerText.includes(${JSON.stringify(value)})`));
    const waitCalls = (path: string, count: number) => waitFor(`${path} request ${count}`, 6_000, () => page.eval<boolean>(`window.__aisLive.calls[${JSON.stringify(path)}] === ${count}`));
    const setQuota = (value: number, credits: number, capturedAt: string) => page.eval(`(() => {
      const row = window.__aisLive.answers['/api/limits'].results[0];
      row.capturedAt = ${JSON.stringify(capturedAt)};
      row.windows[0].usedPercent = ${value};
      row.manualReset.availableCount = ${credits};
    })()`);
    const measure = () => page.eval<number[][]>(`[...document.querySelectorAll('header, main h1, main [role=radiogroup], main [data-slot="card"]')].map((node) => {
      const { x, y, width, height } = node.getBoundingClientRect();
      return [x, y, width, height];
    })`);
    const checkStable = async (before: number[][]) => {
      expect(await measure()).toEqual(before);
      const metrics = await page.eval<{ scrollWidth: number; clientWidth: number }>(MEASURE);
      expect(metrics.scrollWidth).toBeLessThanOrEqual(metrics.clientWidth);
      expect(await page.eval<boolean>(`window.__aisLiveCard === document.querySelector('main [data-key="codex/fixture-codex"][data-slot="card"]')`)).toBe(true);
    };
    const capture = async (label: string) => {
      if (!evidence) return;
      await mkdir(evidence, { recursive: true });
      await writeFile(join(evidence, `sse-${viewport.width}-${label}.png`), await page.screenshot());
    };
    try {
      await open("/identities?provider=codex");
      await waitText("Reset and pool notifications");
      await waitText("Reset credits (2)");
      await waitText("70%");
      await page.eval("document.fonts.ready.then(() => true)");
      const before = await measure();
      expect(before).toHaveLength(5);
      console.log(`Console limits at ${viewport.width}px: ${JSON.stringify(before)}`);
      if (liveBaseline) {
        expect(await page.eval("window.__aisLive.calls['/api/events'] ?? 0")).toBe(0);
        await capture("before");
        return;
      }

      await waitCalls("/api/events", 1);
      expect(await page.eval(`!!document.querySelector(${JSON.stringify(help)})`)).toBe(true);
      await page.eval(`window.__aisLiveCard = document.querySelector('main [data-key="codex/fixture-codex"][data-slot="card"]'); window.__aisLive.ready()`);
      await waitFor("live connection", 5_000, () => page.eval<boolean>(`!document.querySelector(${JSON.stringify(help)})`));

      await setQuota(50, 1, "2026-11-27T08:05:00.000Z");
      await page.eval(`(() => {
        const view = window.__aisLive.answers['/api/limits/auto-reset'].providers[0];
        view.memberClaims['fixture-codex'].status = 'reset';
        view.pools[0].lastClaim.status = 'reset';
        view.pools[0].enabled = true;
        window.__aisLive.send('change', ['limits', 'auto-reset']);
      })()`);
      await waitText("50%");
      await waitText("Reset credits (1)");
      expect(await page.eval("window.__aisLive.calls['/api/limits']")).toBe(2);
      expect(await page.eval("window.__aisLive.calls['/api/limits/auto-reset']")).toBe(2);
      expect(await page.eval("window.__aisLive.calls['/api/pools/usage']")).toBe(1);
      await checkStable(before);

      await page.eval("window.__aisLive.drop()");
      await waitFor("updating signal on loss", 5_000, () => page.eval<boolean>(`!!document.querySelector(${JSON.stringify(help)})`));
      await waitText("50%");
      await checkStable(before);
      await capture("reconnecting");

      await setQuota(30, 1, "2026-11-27T08:08:00.000Z");
      await waitCalls("/api/events", 2);
      await page.eval("window.__aisLive.ready(); window.__aisLive.send('heartbeat', {})");
      await waitText("30%");
      await waitCalls("/api/limits", 3);
      await waitCalls("/api/limits/auto-reset", 3);
      await waitCalls("/api/pools/usage", 2);
      await checkStable(before);
      expect(await page.eval(`!!document.querySelector(${JSON.stringify(help)})`)).toBe(false);
      await setQuota(20, 1, "2026-11-27T08:10:00.000Z");
      await page.eval("window.__aisLive.send('rollover', {})");
      await waitCalls("/api/events", 3);
      expect(await page.eval(`!!document.querySelector(${JSON.stringify(help)})`)).toBe(false);
      await waitText("30%");
      await checkStable(before);
      await page.eval("window.__aisLive.ready()");
      await waitText("20%");
      await waitCalls("/api/limits", 4);
      await waitCalls("/api/limits/auto-reset", 4);
      await waitCalls("/api/pools/usage", 3);
      await checkStable(before);
      expect(await page.eval("window.__aisLive.streamAuth")).toEqual([
        "Bearer SYNTHETIC_FIXTURE_e2e_token", "Bearer SYNTHETIC_FIXTURE_e2e_token", "Bearer SYNTHETIC_FIXTURE_e2e_token",
      ]);
      await capture("after");

      // The detail of the account carries the last claim, with the status that the live update set.
      await page.eval(`document.querySelector('main [data-key="codex/fixture-codex"] a[title="fixture-codex"]').click()`);
      await waitFor("the claim on the detail", 5_000, () => page.eval<boolean>(`(document.querySelector('[data-slot=account-detail]')?.innerText ?? '').includes('Last automatic reset: reset')`));
      await closeDetail();

      // The Pools view of the same page: its pool card carries the setting and the last claim.
      await page.eval(`[...document.querySelectorAll('main [role=radio]')].find(r => r.textContent.trim() === 'Pools').click()`);
      // The text below also shows in the Per provider view, which stays until the view change commits. Wait for the Pools view itself,
      // else the card is taken from the old view (no card there) and the identity check below fails at random.
      await waitFor("the Pools view", 5_000, () => page.eval<boolean>(`!!document.querySelector('main section[aria-label=Pools] [data-slot=card]')`));
      await waitText("Last claim: reset");
      await waitText("Automatic reset on");
      await page.eval(`(() => {
        const link = document.querySelector('main section[aria-label=Pools] a[href*="/identities/pools/codex/${pool}"]');
        window.__aisLivePoolCard = link.closest('[data-slot=card]');
        const rule = window.__aisLive.answers['/api/limits/auto-reset'].providers[0].pools[0];
        rule.enabled = false;
        window.__aisLive.send('change', ['auto-reset']);
      })()`);
      await waitText("Automatic reset off");
      expect(await page.eval<boolean>(`window.__aisLivePoolCard !== null`)).toBe(true);
      expect(await page.eval<boolean>(`window.__aisLivePoolCard === document.querySelector('main section[aria-label=Pools] a[href*="/identities/pools/codex/${pool}"]').closest('[data-slot=card]')`)).toBe(true);
      await waitFor("initial usage figure", 5_000, () => page.eval<boolean>(`
        Array.from(document.querySelectorAll('main [data-slot=card-title]')).some(node => node.textContent === '30')
      `));
      const usageReads = await page.eval<number>("window.__aisLive.calls['/api/usage']");
      await page.eval(`
        window.__aisLive.answers['/api/usage'].results[0].report.totalInput = 40;
        window.__aisLive.send('change', ['usage']);
      `);
      await waitFor("updated usage figure", 5_000, () => page.eval<boolean>(`
        Array.from(document.querySelectorAll('main [data-slot=card-title]')).some(node => node.textContent === '50')
      `));
      expect(await page.eval("window.__aisLive.calls['/api/usage']")).toBe(usageReads + 1);
      expect(await page.eval("window.__aisLive.calls['/api/events']")).toBe(3);
      expect(await page.eval("window.__aisLive.mutations")).toEqual([]);
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
      await page.send("Emulation.setEmulatedMedia", { features: [] });
    }
  }, 40_000);
}

// The height of the compact card against the old full card, and the provider view at a phone and a wide width.
for (const width of [390, 1440]) {
  test(`provider view at ${width}px: card heights and screenshot`, async () => {
    await setViewport(width, width === 390 ? 844 : 900);
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: `(${limitsStub.toString()})(${JSON.stringify({ ...LIMITS_ANSWERS, "/api/usage": { results: [], generatedAt: new Date().toISOString(), cached: true } })})`,
    });
    try {
      await open("/identities?provider=claude");
      await waitFor("claude cards", 10_000, () => page.eval<boolean>(`!!document.querySelector('main [data-key="claude/SYNTHETIC_FIXTURE-long-plan"] [data-slot=compact-window], main [data-key="claude/SYNTHETIC_FIXTURE-long-plan"] [data-slot=limit-block]')`));
      // The pool usage figures must have arrived: no skeleton may be left in the shot.
      await waitFor("pool usage figures", 10_000, () => page.eval<boolean>(`!document.querySelector('main [data-slot=pool-usage-loading], main [data-slot=pool-summary-loading]')`));
      await sleep(400);
      const heights = await page.eval<Record<string, number>>(`Object.fromEntries(['long-plan', 'short-plan'].map((n) => [n, Math.round(document.querySelector('main [data-key="claude/SYNTHETIC_FIXTURE-' + n + '"]').getBoundingClientRect().height)]))`);
      console.log(`card height at ${width}px: ${JSON.stringify(heights)}`);
      const m = await page.eval<{ scrollWidth: number; clientWidth: number }>(MEASURE);
      expect(m.scrollWidth).toBeLessThanOrEqual(m.clientWidth);
      const dir = process.env.AIS_E2E_SHOTS ?? evidence;
      if (dir) {
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, `p2b-provider-${width}.png`), await page.send<{ data: string }>("Page.captureScreenshot", { format: "png", captureBeyondViewport: true }).then((r) => Buffer.from(r.data, "base64")));
      }
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  }, 40_000);
}

for (const width of [360, 1280]) {
  test(`Ultra allowance stays on the account card at ${width}px`, async () => {
    await setViewport(width, width === 360 ? 740 : 900);
    const name = "synthetic-gemini";
    const capturedAt = Date.now();
    const account: LimitsResponse["results"][number] = {
      toolName: "gemini", provider: "gemini", identity: { name, ...SYNTHETIC_IDENTITY },
      status: "live", gatewayManaged: true, windows: [{ label: "month", category: "month", usedPercent: 100 }],
      capturedAt: new Date(capturedAt).toISOString(),
      geminiUltra: { capturedAt, remainingPercent: 0, resetAt: RESET_AT },
    };
    const unknown: LimitsResponse["results"][number] = {
      ...account, identity: { name: "synthetic-other", ...SYNTHETIC_IDENTITY },
      status: "unavailable", windows: [], quotaUnknown: true, geminiUltra: undefined,
    };
    const openCode: LimitsResponse["results"][number] = {
      toolName: "opencode", provider: "opencode-go", identity: { name: "synthetic-go", ...SYNTHETIC_IDENTITY },
      status: "live", windows: [{ label: "Week", category: "week", usedPercent: 22 }], plan: "Go",
    };
    const answers = {
      ...LIMITS_ANSWERS,
      "/api/status": { ok: true, version: "fixture", home: "/synthetic", aisHome: "/synthetic/ais", tools: [] },
      "/api/pools/usage": { ...SYNTHETIC_POOLS, pools: [] },
      "/api/identities": { registries: [] },
      "/api/auth": { entries: [{ toolName: "gemini", identity: name, kind: "oauth", state: "ok", route: "google-ai-plan", fixable: [] }] },
      "/api/auth/refresh": { results: [], rows: [], gateway: { state: "ok" } },
      "/api/limits": { ...SYNTHETIC_LIMITS, results: [account, unknown, openCode] },
    };
    const refreshed = {
      ...SYNTHETIC_LIMITS,
      results: [{ ...unknown, identity: account.identity, error: "OpenCode could not verify the allowance." }],
    };
    const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
      source: `(${limitsStub.toString()})(${JSON.stringify(answers)});
        const read = window.fetch.bind(window);
        window.fetch = (input, init) => {
          const url = new URL(input instanceof Request ? input.url : input, location.href);
          if (url.pathname === '/api/limits' && url.searchParams.get('refresh') === '1' &&
              url.searchParams.get('tool') === 'gemini' && url.searchParams.get('identity') === ${JSON.stringify(name)}) {
            const failed = ${JSON.stringify(refreshed)};
            failed.results[0].capturedAt = new Date().toISOString();
            return Promise.resolve(Response.json(failed));
          }
          if (url.pathname === '/api/limits' && url.searchParams.get('maxAge') === '5' && !url.searchParams.has('refresh')) {
            const next = ${JSON.stringify(answers["/api/limits"])};
            const row = next.results[0];
            row.capturedAt = new Date().toISOString();
            row.geminiUltra.capturedAt = Date.now();
            row.geminiUltra.remainingPercent = 72;
            return Promise.resolve(Response.json(next));
          }
          return read(input, init);
        };`,
    });
    try {
      for (const variant of ["compact", "full"]) {
        await open(variant === "compact" ? "/identities?provider=gemini" : `/identities/gemini/${name}`);
        const card = `document.querySelector('[data-key="gemini/${name}"][data-variant=${variant}]')`;
        const allowance = `${card}?.querySelector('[data-slot=gemini-ultra-allowance]')`;
        await waitFor(`${variant} Ultra allowance`, 10_000, () => page.eval<boolean>(`!!(${allowance})`));
        const text = await page.eval<string>(`(${allowance}).innerText`);
        for (const label of ["Monthly allowance", "0% remaining", "Resets", "Checked", "100% used"]) {
          expect(text).toContain(label);
        }
        expect(text).not.toContain("Model usage shares unavailable");
        if (variant === "compact") {
          expect(await page.eval(`!!document.querySelector('[data-key="gemini/synthetic-other"] [data-slot=quota-unknown]')`)).toBe(true);
        }
        const measured = await page.eval<{ scrollWidth: number; clientWidth: number }>(MEASURE);
        expect(measured.scrollWidth).toBeLessThanOrEqual(measured.clientWidth);
        if (evidence) {
          await mkdir(evidence, { recursive: true });
          await page.eval(`(${allowance}).scrollIntoView({ block: 'center' })`);
          await writeFile(join(evidence, `gemini-ultra-${variant}-${width}.png`), await page.screenshot());
        }
        if (variant === "full" && width === 360) {
          await waitFor("automatic allowance renewal without a button click", 22_000, () =>
            page.eval<boolean>(`!!(${allowance})?.innerText.includes("28% used")`));
        }
        await page.eval(`${card}.querySelector('button[aria-label="Refresh ${name}"]').click()`);
        await waitFor("refused account refresh clears allowance", 5_000, () => page.eval<boolean>(`
          !(${allowance}) && !!${card}?.querySelector('[data-slot=quota-unknown]')
        `));
      }
    } finally {
      await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
    }
  }, 40_000);
}

const VOICE_VIEWPORTS = [
  { width: 390, height: 844, mobile: true },
  { width: 375, height: 667, mobile: true },
  { width: 412, height: 915, mobile: true },
  { width: 360, height: 740, mobile: true },
  { width: 1280, height: 800, mobile: false },
  { width: 1440, height: 900, mobile: false },
];

for (const vp of VOICE_VIEWPORTS) {
  test(`/voice fits 100% inside ${vp.width}x${vp.height} with zero overflow and clean Call dock`, async () => {
    await page.send("Emulation.setDeviceMetricsOverride", {
      width: vp.width,
      height: vp.height,
      deviceScaleFactor: 1,
      mobile: vp.mobile,
    });
    await open("/voice");
    await waitFor("voice control dock", 10_000, () =>
      page.eval<boolean>(`!!document.querySelector('[data-slot="voice-control-dock"]')`),
    );
    await sleep(200);

    const measureVoice = async () =>
      page.eval<{
        innerWidth: number;
        innerHeight: number;
        scrollWidth: number;
        clientWidth: number;
        scrollHeight: number;
        clientHeight: number;
        dockTop: number;
        dockBottom: number;
        dockLeft: number;
        dockRight: number;
        callBottom: number;
        hasAddButton: boolean;
        hasLegacyCallButton: boolean;
        micCenterDelta: number | null;
        hasLetThemContinue: boolean;
        hasDirectGroupToggle: boolean;
        hasJoinAll: boolean;
        clippedControls: string[];
        hasAlert: boolean;
        alertBottom: number;
      }>(`(() => {
        const de = document.documentElement;
        const dock = document.querySelector('[data-slot="voice-control-dock"]');
        const dockRect = dock.getBoundingClientRect();
        const micControl = document.querySelector('[data-slot="voice-mic-control"]');
        const micRect = micControl ? micControl.getBoundingClientRect() : null;
        const micCenterDelta = micRect
          ? Math.abs((micRect.left + micRect.right) / 2 - (dockRect.left + dockRect.right) / 2)
          : null;
        const allButtons = [...document.querySelectorAll('button')];
        const hasLetThemContinue = allButtons.some((b) =>
          /let them continue/i.test(b.textContent || ''),
        );
        const hasDirectGroupToggle = allButtons.some((b) =>
          /^(direct|group|round-table)$/i.test((b.textContent || '').trim()),
        );
        const hasJoinAll = allButtons.some((b) =>
          /(join all|call all)/i.test(b.textContent || ''),
        );
        const callBtn = dock.querySelector('[data-slot="voice-room-add-button"], [data-slot="voice-end-call-button"]');
        const callRect = callBtn ? callBtn.getBoundingClientRect() : dockRect;
        const footer = dock.closest('footer');
        const controls = footer ? [...footer.querySelectorAll('button')] : [...dock.querySelectorAll('button')];
        const clippedControls = [];
        for (const c of controls) {
          const r = c.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) continue;
          if (r.bottom > window.innerHeight + 0.5 || r['top'] < -0.5 || r.left < -0.5 || r.right > window.innerWidth + 0.5) {
            clippedControls.push((c.textContent || c.getAttribute('aria-label') || '').trim() + ' [' + Math.round(r.left) + ',' + Math.round(r['top']) + ',' + Math.round(r.right) + ',' + Math.round(r.bottom) + ']');
          }
        }
        const alertEl = document.querySelector('main [role="alert"]');
        const alertRect = alertEl ? alertEl.getBoundingClientRect() : null;
        return {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          scrollWidth: de.scrollWidth,
          clientWidth: de.clientWidth,
          scrollHeight: de.scrollHeight,
          clientHeight: de.clientHeight,
          dockTop: dockRect['top'],
          dockBottom: dockRect.bottom,
          dockLeft: dockRect.left,
          dockRight: dockRect.right,
          callBottom: callRect.bottom,
          hasAddButton: Boolean(dock.querySelector('[data-slot="voice-room-add-button"]')),
          hasLegacyCallButton: Boolean(dock.querySelector('[data-slot="voice-call-button"]')),
          micCenterDelta,
          hasLetThemContinue,
          hasDirectGroupToggle,
          hasJoinAll,
          clippedControls,
          hasAlert: Boolean(alertEl),
          alertBottom: alertRect ? alertRect.bottom : 0,
        };
      })()`);

    const initial = await measureVoice();
    const detail = JSON.stringify(initial);
    expect(initial.scrollWidth, detail).toBeLessThanOrEqual(initial.clientWidth);
    expect(initial.scrollHeight, detail).toBeLessThanOrEqual(initial.innerHeight);
    expect(initial.dockTop, detail).toBeGreaterThanOrEqual(0);
    expect(initial.dockBottom, detail).toBeLessThanOrEqual(initial.innerHeight);
    expect(initial.callBottom, detail).toBeLessThanOrEqual(initial.innerHeight);
    expect(initial.hasAddButton, detail).toBe(true);
    expect(initial.hasLegacyCallButton, detail).toBe(false);
    expect(initial.dockLeft, detail).toBeGreaterThanOrEqual(0);
    expect(initial.dockRight, detail).toBeLessThanOrEqual(initial.innerWidth);
    expect(initial.micCenterDelta, detail).not.toBeNull();
    expect(initial.micCenterDelta!, detail).toBeLessThanOrEqual(2);
    expect(initial.hasLetThemContinue, detail).toBe(false);
    expect(initial.hasDirectGroupToggle, detail).toBe(false);
    expect(initial.hasJoinAll, detail).toBe(false);
    expect(initial.clippedControls, detail).toEqual([]);

    // Verify single circular mic button (no separate mode toggle pill), Open Mic tap-to-mute,
    // and hold + drag-up mode swap (Open Mic <-> Push-to-Talk) with persistence across reload.
    const micShape = await page.eval<{
      hasOldToggle: boolean;
      width: number;
      height: number;
      mode: string | null;
      state: string | null;
      borderRadius: string;
    }>(`(() => {
      const btn = document.querySelector('[data-slot="voice-mic-button"]');
      const r = btn.getBoundingClientRect();
      return {
        hasOldToggle: Boolean(document.querySelector('[data-slot="voice-mic-mode-toggle"]')),
        width: r.width,
        height: r.height,
        mode: btn.getAttribute('data-mic-mode'),
        state: btn.getAttribute('data-mic-state'),
        borderRadius: getComputedStyle(btn).borderRadius,
      };
    })()`);
    expect(micShape.hasOldToggle).toBe(false);
    expect(Math.abs(micShape.width - micShape.height)).toBeLessThanOrEqual(1);
    expect(micShape.mode).toBe("open");
    expect(micShape.state).toBe("open-live");

    if (evidence && (vp.width === 390 || vp.width === 1440)) {
      await mkdir(evidence, { recursive: true });
      await writeFile(join(evidence, `voice-${vp.width}x${vp.height}-open-live.png`), await page.screenshot());
    }

    // Tap in Open Mic mode -> toggles to muted
    await page.eval(`(() => {
      const btn = document.querySelector('[data-slot="voice-mic-button"]');
      const r = btn.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r['top'] + r.height / 2;
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 11, pointerType: 'mouse', button: 0, clientX: cx, clientY: cy }));
      btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 11, pointerType: 'mouse', button: 0, clientX: cx, clientY: cy }));
    })()`);
    await sleep(100);
    expect(await page.eval<string | null>(`document.querySelector('[data-slot="voice-mic-button"]')?.getAttribute('data-mic-state')`)).toBe("open-muted");
    if (evidence && (vp.width === 390 || vp.width === 1440)) {
      await writeFile(join(evidence, `voice-${vp.width}x${vp.height}-open-muted.png`), await page.screenshot());
    }

    // Hold + drag up >= 56px in Open Mic mode -> swaps to Push-to-Talk
    await page.eval(`(() => {
      const btn = document.querySelector('[data-slot="voice-mic-button"]');
      const r = btn.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r['top'] + r.height / 2;
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 12, pointerType: 'mouse', button: 0, clientX: cx, clientY: cy }));
      btn.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 12, pointerType: 'mouse', button: 0, clientX: cx, clientY: cy - 60 }));
      btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 12, pointerType: 'mouse', button: 0, clientX: cx, clientY: cy - 60 }));
    })()`);
    await sleep(100);
    const inPtt = await measureVoice();
    const pttDetail = JSON.stringify(inPtt);
    expect(inPtt.micCenterDelta, pttDetail).not.toBeNull();
    expect(inPtt.micCenterDelta!, pttDetail).toBeLessThanOrEqual(2);
    expect(inPtt.clippedControls, pttDetail).toEqual([]);
    expect(await page.eval<string | null>(`document.querySelector('[data-slot="voice-mic-button"]')?.getAttribute('data-mic-mode')`)).toBe("ptt");
    expect(await page.eval<string | null>(`document.querySelector('[data-slot="voice-mic-button"]')?.getAttribute('data-mic-state')`)).toBe("ptt-idle");
    if (evidence && (vp.width === 390 || vp.width === 1440)) {
      await writeFile(join(evidence, `voice-${vp.width}x${vp.height}-ptt-idle.png`), await page.screenshot());
    }

    // Hold in PTT mode -> shows drag-up swap pill ("Open Mic") above the circular button
    await page.eval(`(() => {
      const btn = document.querySelector('[data-slot="voice-mic-button"]');
      const r = btn.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r['top'] + r.height / 2;
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 13, pointerType: 'mouse', button: 0, clientX: cx, clientY: cy }));
      btn.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 13, pointerType: 'mouse', button: 0, clientX: cx, clientY: cy - 28 }));
    })()`);
    await sleep(100);
    const swapPillText = await page.eval<string>(`document.querySelector('[data-slot="voice-mic-swap-pill"]')?.textContent?.trim() || ''`);
    expect(swapPillText).toContain("Open Mic");
    if (evidence && (vp.width === 390 || vp.width === 1440)) {
      await writeFile(join(evidence, `voice-${vp.width}x${vp.height}-ptt-holding.png`), await page.screenshot());
    }

    // Complete drag up past threshold -> swaps back to Open Mic live (unmuted)
    await page.eval(`(() => {
      const btn = document.querySelector('[data-slot="voice-mic-button"]');
      const r = btn.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r['top'] + r.height / 2;
      btn.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 13, pointerType: 'mouse', button: 0, clientX: cx, clientY: cy - 64 }));
      btn.dispatchEvent(new PointerEvent('pointerup', { bubbles: true, pointerId: 13, pointerType: 'mouse', button: 0, clientX: cx, clientY: cy - 64 }));
    })()`);
    await sleep(100);
    expect(await page.eval<string | null>(`document.querySelector('[data-slot="voice-mic-button"]')?.getAttribute('data-mic-mode')`)).toBe("open");
    expect(await page.eval<string | null>(`document.querySelector('[data-slot="voice-mic-button"]')?.getAttribute('data-mic-state')`)).toBe("open-live");

    // Open the room roster popup from Add, inspect New Agent form, and tick 1 agent to join immediately
    // (unconfigured gateway in e2e returns an error; verify the error banner never pushes the dock off-screen).
    await page.eval(`document.querySelector('[data-slot="voice-room-add-button"]')['click']()`);
    await waitFor("voice call modal", 5_000, () =>
      page.eval<boolean>(`!!document.querySelector('[data-slot="voice-call-modal"]')`),
    );
    await sleep(120);

    if (evidence && vp.width === 1440) {
      await page.eval(`document.querySelector('[data-slot="voice-call-new-agent-toggle"]')['click']()`);
      await waitFor("new agent form", 3_000, () =>
        page.eval<boolean>(`!!document.querySelector('[data-slot="voice-call-new-agent-form"]')`),
      );
      await sleep(120);
      await mkdir(evidence, { recursive: true });
      await writeFile(join(evidence, "voice-call-modal-new-agent.png"), await page.screenshot());
      await page.eval(`document.querySelector('[data-slot="voice-call-new-agent-toggle"]')['click']()`);
      await sleep(80);
    }

    await page.eval(`(() => {
      const firstCheck = document.querySelector('[data-slot="voice-call-agent-row"] input[type="checkbox"]');
      if (firstCheck) firstCheck['click']();
    })()`);
    await sleep(60);
    await page.eval(`(() => {
      const doneBtn = [...document.querySelectorAll('[data-slot="voice-call-modal"] button')].find(
        (b) => (b.textContent || '').trim() === 'Done',
      );
      if (doneBtn) doneBtn['click']();
    })()`);

    await waitFor("voice error alert", 5_000, () =>
      page.eval<boolean>(`!!document.querySelector('main [role="alert"]')`),
    ).catch(() => undefined);
    await sleep(150);

    const withAlert = await measureVoice();
    const alertDetail = JSON.stringify(withAlert);
    expect(withAlert.scrollWidth, alertDetail).toBeLessThanOrEqual(withAlert.clientWidth);
    expect(withAlert.scrollHeight, alertDetail).toBeLessThanOrEqual(withAlert.innerHeight);
    expect(withAlert.dockBottom, alertDetail).toBeLessThanOrEqual(withAlert.innerHeight);
    expect(withAlert.callBottom, alertDetail).toBeLessThanOrEqual(withAlert.innerHeight);
    expect(withAlert.clippedControls, alertDetail).toEqual([]);

    // Live voice debug drawer: the footer Bug button opens it (desktop side panel, phone drawer tab)
    // with zero horizontal overflow, inside the viewport, and with its controls reachable.
    // The open state persists in the panel prefs, so an earlier viewport may have left it open: click only when closed.
    const debugVisible = () => page.eval<boolean>(`!!document.querySelector('[data-slot="voice-debug-drawer"]')`);
    if (!(await debugVisible())) {
      await page.eval(`document.querySelector('[data-slot="voice-debug-toggle"]')['click']()`);
    }
    await waitFor("voice debug drawer", 5_000, debugVisible);
    await sleep(200);
    const debugDrawer = await page.eval<{
      innerWidth: number;
      scrollWidth: number;
      clientWidth: number;
      drawerLeft: number;
      drawerRight: number;
      drawerScrollWidth: number;
      drawerClientWidth: number;
      overflowingChildren: string[];
      buttons: string[];
    }>(`(() => {
      const de = document.documentElement;
      const drawer = document.querySelector('[data-slot="voice-debug-drawer"]');
      const r = drawer.getBoundingClientRect();
      const overflowingChildren = [];
      for (const el of drawer.querySelectorAll('*')) {
        const c = el.getBoundingClientRect();
        if (c.width === 0 && c.height === 0) continue;
        if (c.right > r.right + 0.5 || c.left < r.left - 0.5) {
          overflowingChildren.push(el.tagName.toLowerCase() + ':' + (el.textContent || '').trim().slice(0, 24));
        }
      }
      const buttons = [...drawer.querySelectorAll('button')].map((b) => (b.textContent || b.getAttribute('aria-label') || '').trim());
      return {
        innerWidth: window.innerWidth,
        scrollWidth: de.scrollWidth,
        clientWidth: de.clientWidth,
        drawerLeft: r.left,
        drawerRight: r.right,
        drawerScrollWidth: drawer.scrollWidth,
        drawerClientWidth: drawer.clientWidth,
        overflowingChildren,
        buttons,
      };
    })()`);
    const debugDetail = JSON.stringify(debugDrawer);
    expect(debugDrawer.scrollWidth, debugDetail).toBeLessThanOrEqual(debugDrawer.clientWidth);
    expect(debugDrawer.drawerLeft, debugDetail).toBeGreaterThanOrEqual(-0.5);
    expect(debugDrawer.drawerRight, debugDetail).toBeLessThanOrEqual(debugDrawer.innerWidth + 0.5);
    expect(debugDrawer.drawerScrollWidth, debugDetail).toBeLessThanOrEqual(debugDrawer.drawerClientWidth);
    expect(debugDrawer.overflowingChildren, debugDetail).toEqual([]);
    expect(debugDrawer.buttons.some((b) => /copy debug json/i.test(b)), debugDetail).toBe(true);
    expect(debugDrawer.buttons.some((b) => /^clear$/i.test(b)), debugDetail).toBe(true);
    expect(debugDrawer.buttons.some((b) => /pause/i.test(b)), debugDetail).toBe(true);
    if (evidence && (vp.width === 360 || vp.width === 1440)) {
      await writeFile(join(evidence, `voice-${vp.width}x${vp.height}-debug-drawer.png`), await page.screenshot());
    }

    // Close it again: the toggle is a real control, and later layout checks must not start with it open.
    await page.eval(`document.querySelector('[data-slot="voice-debug-toggle"]')?.['click']()`).catch(() => undefined);
    if (await debugVisible()) {
      await page.eval(`(() => {
        const closeBtn = document.querySelector('[aria-label="Close voice debug"], [aria-label="Close activity panel"]');
        if (closeBtn) closeBtn['click']();
      })()`);
    }
    await waitFor("voice debug drawer closed", 5_000, async () => !(await debugVisible()));
  }, 40_000);
}

test("/voice desktop 3-panel layout, independent drag-resize, and flash-free multi-agent auras", async () => {
  const setDesktopViewport = async (width: number, height: number) => {
    await page.send("Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });
  };

  type HandleInfo = {
    left: number;
    top: number;
    width: number;
    height: number;
    role: string | null;
    orientation: string | null;
    label: string | null;
    valueMin: number;
    valueMax: number;
    valueNow: number;
  };

  const measurePanels = () =>
    page.eval<{
      containerWidth: number;
      stageWidth: number;
      voiceWidth: number | null;
      t3Width: number | null;
      voiceHandle: HandleInfo | null;
      t3Handle: HandleInfo | null;
      storedVoiceWidth: string | null;
      storedT3Width: string | null;
      scrollWidth: number;
      clientWidth: number;
      auraCount: number;
      canvasWidth: number;
      canvasHeight: number;
      litRegions: number;
      nonBackdropPixels: number;
    }>(`(() => {
      const readHandle = (sel) => {
        const el = document.querySelector(sel);
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return {
          left: r.left,
          top: r['top'],
          width: r.width,
          height: r.height,
          role: el.getAttribute('role'),
          orientation: el.getAttribute('aria-orientation'),
          label: el.getAttribute('aria-label'),
          valueMin: Number(el.getAttribute('aria-valuemin')),
          valueMax: Number(el.getAttribute('aria-valuemax')),
          valueNow: Number(el.getAttribute('aria-valuenow')),
        };
      };
      const container = document.querySelector('[data-slot="voice-stage"]');
      const stage = document.querySelector('[data-slot="voice-main-stage"]');
      const voicePanel = document.querySelector('[data-slot="voice-chat-panel"]');
      const t3Panel = document.querySelector('[data-slot="voice-t3-panel"]');
      const canvas = document.querySelector('[data-slot="voice-aura-canvas"]');
      let litRegions = 0;
      let nonBackdropPixels = 0;
      if (canvas && canvas.width > 0 && canvas.height > 0) {
        const ctx = canvas.getContext('2d');
        if (ctx) {
          const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
          const regions = new Set();
          const stride = 6;
          for (let y = 0; y < canvas.height; y += stride) {
            for (let x = 0; x < canvas.width; x += stride) {
              const i = (y * canvas.width + x) * 4;
              const r = data[i], g = data[i + 1], b = data[i + 2];
              if (Math.abs(r - 9) + Math.abs(g - 10) + Math.abs(b - 15) > 28) {
                nonBackdropPixels++;
                const qx = x < canvas.width / 2 ? 0 : 1;
                const qy = y < canvas.height / 2 ? 0 : 1;
                regions.add(qx + ',' + qy);
              }
            }
          }
          litRegions = regions.size;
        }
      }
      return {
        containerWidth: container ? Math.round(container.getBoundingClientRect().width) : 0,
        stageWidth: stage ? Math.round(stage.getBoundingClientRect().width) : 0,
        voiceWidth: voicePanel ? Math.round(voicePanel.getBoundingClientRect().width) : null,
        t3Width: t3Panel ? Math.round(t3Panel.getBoundingClientRect().width) : null,
        voiceHandle: readHandle('[data-slot="voice-chat-resize-handle"]'),
        t3Handle: readHandle('[data-slot="voice-t3-resize-handle"]'),
        storedVoiceWidth: window.localStorage.getItem('ais.voice.panelWidth'),
        storedT3Width: window.localStorage.getItem('ais.voice.t3PanelWidth'),
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
        auraCount: canvas ? Number(canvas.getAttribute('data-aura-count') || '0') : 0,
        canvasWidth: canvas ? canvas.width : 0,
        canvasHeight: canvas ? canvas.height : 0,
        litRegions,
        nonBackdropPixels,
      };
    })()`);

  const dragHandleTo = async (which: "voice" | "t3", targetX: number): Promise<number[]> => {
    const before = await measurePanels();
    const handle = which === "voice" ? before.voiceHandle : before.t3Handle;
    if (!handle) throw new Error(`${which} resize handle not found`);
    const startX = handle.left + handle.width / 2;
    const y = handle.top + Math.min(200, handle.height / 2);
    const midFramePixels: number[] = [];
    await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: startX, y, buttons: 0 });
    await page.send("Input.dispatchMouseEvent", { type: "mousePressed", x: startX, y, button: "left", clickCount: 1, buttons: 1 });
    const steps = 6;
    for (let i = 1; i <= steps; i++) {
      const x = startX + ((targetX - startX) * i) / steps;
      await page.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "left", buttons: 1 });
      // Verify the canvas never flashes blank mid-drag
      const mid = await page.eval<number>(`(() => {
        const c = document.querySelector('[data-slot="voice-aura-canvas"]');
        if (!c || c.width === 0 || c.height === 0) return 0;
        const ctx = c.getContext('2d');
        if (!ctx) return 0;
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        let lit = 0;
        for (let i = 0; i < d.length; i += 40) {
          if (Math.abs(d[i] - 9) + Math.abs(d[i + 1] - 10) + Math.abs(d[i + 2] - 15) > 28) lit++;
        }
        return lit;
      })()`);
      midFramePixels.push(mid);
    }
    await page.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: targetX, y, button: "left", clickCount: 1, buttons: 0 });
    await sleep(100);
    return midFramePixels;
  };

  await setDesktopViewport(1440, 900);
  await open("/voice");
  await page.eval(`window.localStorage.removeItem('ais.voice.panelPrefs'); window.localStorage.removeItem('ais.voice.panelWidth'); window.localStorage.removeItem('ais.voice.t3PanelWidth');`);
  await open("/voice");
  await waitFor("voice chat resize handle", 10_000, () =>
    page.eval<boolean>(`!!document.querySelector('[data-slot="voice-chat-resize-handle"]')`),
  );
  await sleep(200);

  // Default desktop state: Stage + Voice chat open, T3 thread closed, calm standby orb (0 active agents in room)
  const initial = await measurePanels();
  expect(initial.voiceWidth).toBe(384);
  expect(initial.t3Width).toBeNull();
  expect(initial.stageWidth).toBe(initial.containerWidth - 384);
  expect(initial.voiceHandle?.role).toBe("separator");
  expect(initial.voiceHandle?.orientation).toBe("vertical");
  expect(initial.voiceHandle?.label).toBe("Resize voice chat panel");
  expect(initial.auraCount).toBe(0);
  expect(initial.litRegions).toBeGreaterThanOrEqual(1);
  expect(initial.nonBackdropPixels).toBeGreaterThan(200);
  expect(initial.scrollWidth).toBeLessThanOrEqual(initial.clientWidth);

  // Open T3 thread panel alongside Voice chat -> all 3 panels open simultaneously!
  await page.eval(`document.querySelector('[data-slot="t3-thread-toggle"]')['click']()`);
  await waitFor("t3 panel open", 5_000, () =>
    page.eval<boolean>(`!!document.querySelector('[data-slot="voice-t3-panel"]')`),
  );
  await sleep(200);

  const allThree = await measurePanels();
  expect(allThree.voiceWidth).toBe(384);
  expect(allThree.t3Width).toBe(384);
  expect(allThree.stageWidth).toBe(allThree.containerWidth - 768);
  expect(allThree.stageWidth).toBeGreaterThanOrEqual(360);
  expect(allThree.t3Handle?.role).toBe("separator");
  expect(allThree.t3Handle?.orientation).toBe("vertical");
  expect(allThree.t3Handle?.label).toBe("Resize T3 thread panel");
  expect(allThree.litRegions).toBeGreaterThanOrEqual(1);
  expect(allThree.scrollWidth).toBeLessThanOrEqual(allThree.clientWidth);

  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await writeFile(join(evidence, "voice-3panel-all-open.png"), await page.screenshot());
  }

  // Drag T3 thread panel wider by 48px (within MIN_STAGE_WIDTH headroom) and verify zero blank canvas frames during drag
  const t3StartX = allThree.t3Handle!.left + allThree.t3Handle!.width / 2;
  const t3DragPixels = await dragHandleTo("t3", t3StartX - 48);
  expect(t3DragPixels.every((px) => px > 40), `canvas flashed blank during T3 drag: ${JSON.stringify(t3DragPixels)}`).toBe(true);

  const afterT3Drag = await measurePanels();
  expect(afterT3Drag.t3Width).toBeGreaterThanOrEqual(424);
  expect(afterT3Drag.t3Width).toBeLessThanOrEqual(440);
  expect(afterT3Drag.voiceWidth).toBe(384);
  expect(afterT3Drag.stageWidth).toBeGreaterThanOrEqual(360);
  expect(Number(afterT3Drag.storedT3Width)).toBe(afterT3Drag.t3Width);

  // Drag Voice chat panel narrower to 340px and verify zero blank canvas frames during drag
  const voiceStartX = afterT3Drag.voiceHandle!.left + afterT3Drag.voiceHandle!.width / 2;
  const voiceDragPixels = await dragHandleTo("voice", voiceStartX + 44);
  expect(voiceDragPixels.every((px) => px > 40), `canvas flashed blank during voice drag: ${JSON.stringify(voiceDragPixels)}`).toBe(true);

  const afterBothDrags = await measurePanels();
  expect(afterBothDrags.voiceWidth).toBeGreaterThanOrEqual(332);
  expect(afterBothDrags.voiceWidth).toBeLessThanOrEqual(348);
  expect(afterBothDrags.t3Width).toBe(afterT3Drag.t3Width);
  expect(Number(afterBothDrags.storedVoiceWidth)).toBe(afterBothDrags.voiceWidth);
  expect(afterBothDrags.scrollWidth).toBeLessThanOrEqual(afterBothDrags.clientWidth);

  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await writeFile(join(evidence, "voice-3panel-resized.png"), await page.screenshot());
  }

  // Reload WITHOUT clicking any toggle: BOTH panels must stay open automatically at their saved widths
  await open("/voice");
  await waitFor("reloaded voice chat and t3 panels", 10_000, () =>
    page.eval<boolean>(`!!document.querySelector('[data-slot="voice-chat-panel"]') && !!document.querySelector('[data-slot="voice-t3-panel"]')`),
  );
  await sleep(150);

  const reloaded = await measurePanels();
  expect(reloaded.voiceWidth).toBe(afterBothDrags.voiceWidth);
  expect(reloaded.t3Width).toBe(afterBothDrags.t3Width);
  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await writeFile(join(evidence, "voice-reloaded-both-open.png"), await page.screenshot());
  }

  // Toggle Voice chat off -> Stage + T3 thread only, then reload and assert Voice chat stays collapsed and T3 stays open
  await page.eval(`document.querySelector('[data-slot="voice-chat-toggle"]')['click']()`);
  await waitFor("voice chat hidden", 5_000, () =>
    page.eval<boolean>(`!document.querySelector('[data-slot="voice-chat-panel"]')`),
  );
  await sleep(120);
  const t3Only = await measurePanels();
  expect(t3Only.voiceWidth).toBeNull();
  expect(t3Only.t3Width).toBe(afterBothDrags.t3Width);
  expect(t3Only.stageWidth).toBe(t3Only.containerWidth - t3Only.t3Width!);

  await open("/voice");
  await waitFor("reloaded t3-only state", 10_000, () =>
    page.eval<boolean>(`!document.querySelector('[data-slot="voice-chat-panel"]') && !!document.querySelector('[data-slot="voice-t3-panel"]')`),
  );
  await sleep(150);
  const reloadedT3Only = await measurePanels();
  expect(reloadedT3Only.voiceWidth).toBeNull();
  expect(reloadedT3Only.t3Width).toBe(afterBothDrags.t3Width);
  expect(reloadedT3Only.stageWidth).toBe(reloadedT3Only.containerWidth - reloadedT3Only.t3Width!);
  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await writeFile(join(evidence, "voice-reloaded-t3-only.png"), await page.screenshot());
  }

  // Toggle T3 thread off -> Voice stage only (both panels hidden), then reload and assert both stay collapsed
  await page.eval(`document.querySelector('[data-slot="t3-thread-toggle"]')['click']()`);
  await waitFor("t3 panel hidden", 5_000, () =>
    page.eval<boolean>(`!document.querySelector('[data-slot="voice-t3-panel"]')`),
  );
  await sleep(150);
  const stageOnly = await measurePanels();
  expect(stageOnly.voiceWidth).toBeNull();
  expect(stageOnly.t3Width).toBeNull();
  expect(stageOnly.stageWidth).toBe(stageOnly.containerWidth);
  expect(stageOnly.litRegions).toBeGreaterThanOrEqual(1);

  await open("/voice");
  await waitFor("reloaded stage-only state", 10_000, () =>
    page.eval<boolean>(`!!document.querySelector('[data-slot="voice-control-dock"]') && !document.querySelector('[data-slot="voice-chat-panel"]') && !document.querySelector('[data-slot="voice-t3-panel"]')`),
  );
  await sleep(150);
  const reloadedStageOnly = await measurePanels();
  expect(reloadedStageOnly.voiceWidth).toBeNull();
  expect(reloadedStageOnly.t3Width).toBeNull();
  expect(reloadedStageOnly.stageWidth).toBe(reloadedStageOnly.containerWidth);
  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await writeFile(join(evidence, "voice-stage-only-multi-aura.png"), await page.screenshot());
    await writeFile(join(evidence, "voice-reloaded-both-collapsed.png"), await page.screenshot());
  }

  // Re-open Voice chat only (T3 stays collapsed), reload, and assert Voice chat stays open at its saved width while T3 stays collapsed
  await page.eval(`document.querySelector('[data-slot="voice-chat-toggle"]')['click']()`);
  await waitFor("voice chat reopened", 5_000, () =>
    page.eval<boolean>(`!!document.querySelector('[data-slot="voice-chat-panel"]') && !document.querySelector('[data-slot="voice-t3-panel"]')`),
  );
  await open("/voice");
  await waitFor("reloaded voice-only state", 10_000, () =>
    page.eval<boolean>(`!!document.querySelector('[data-slot="voice-chat-panel"]') && !document.querySelector('[data-slot="voice-t3-panel"]')`),
  );
  await sleep(150);
  const reloadedVoiceOnly = await measurePanels();
  expect(reloadedVoiceOnly.voiceWidth).toBe(afterBothDrags.voiceWidth);
  expect(reloadedVoiceOnly.t3Width).toBeNull();
  expect(reloadedVoiceOnly.stageWidth).toBe(reloadedVoiceOnly.containerWidth - reloadedVoiceOnly.voiceWidth!);
  if (evidence) {
    await mkdir(evidence, { recursive: true });
    await writeFile(join(evidence, "voice-reloaded-voice-only.png"), await page.screenshot());
  }

  // Re-open T3 alongside Voice chat at 1280x800 and verify clamping + zero horizontal overflow
  await setDesktopViewport(1280, 800);
  await page.eval(`document.querySelector('[data-slot="t3-thread-toggle"]')['click']();`);
  await waitFor("both panels reopened", 5_000, () =>
    page.eval<boolean>(`!!document.querySelector('[data-slot="voice-chat-panel"]') && !!document.querySelector('[data-slot="voice-t3-panel"]')`),
  );
  await sleep(200);
  const at1280 = await measurePanels();
  expect(at1280.stageWidth).toBeGreaterThanOrEqual(360);
  expect(at1280.voiceWidth).toBeGreaterThanOrEqual(320);
  expect(at1280.t3Width).toBeGreaterThanOrEqual(320);
  expect(at1280.scrollWidth).toBeLessThanOrEqual(at1280.clientWidth);

  await page.eval(`window.localStorage.removeItem('ais.voice.panelPrefs'); window.localStorage.removeItem('ais.voice.panelWidth'); window.localStorage.removeItem('ais.voice.t3PanelWidth');`);
}, 60_000);

test("/voice desktop chat feed renders right-aligned user bubbles, left-aligned provider-tinted agent bubbles, and centred system pills", async () => {
  await page.send("Emulation.setDeviceMetricsOverride", {
    width: 1440,
    height: 900,
    deviceScaleFactor: 1,
    mobile: false,
  });

  const voiceChatStub = () => {
    const realFetch = window.fetch.bind(window);
    const stubFetch = (input: RequestInfo | URL, init?: RequestInit) => {
      const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const u = new URL(raw, location.href);
      if (u.origin === location.origin) {
        if (u.pathname === "/api/voice/config") {
          return Promise.resolve(
            Response.json({
              gatewayConfigured: true,
              providers: [
                {
                  id: "grok",
                  label: "Grok Realtime",
                  transport: "websocket",
                  defaultModel: "grok-voice-realtime",
                  models: ["grok-voice-realtime"],
                  defaultVoice: "Eve",
                  voices: ["Eve"],
                  pathSuffix: "/xai/v1/realtime",
                },
                {
                  id: "gemini",
                  label: "Gemini Live",
                  transport: "websocket",
                  defaultModel: "models/proactive-observer-v10",
                  models: ["models/proactive-observer-v10"],
                  defaultVoice: "Aoede",
                  voices: ["Aoede"],
                  pathSuffix: "/v1beta/live",
                },
                {
                  id: "codex",
                  label: "ChatGPT / Codex Realtime",
                  transport: "webrtc",
                  defaultModel: "gpt-realtime-1.5",
                  models: ["gpt-realtime-1.5"],
                  defaultVoice: "alloy",
                  voices: ["alloy"],
                  pathSuffix: "/realtime/calls",
                },
              ],
              apps: [],
              t3: { configured: true },
            }),
          );
        }
        if (u.pathname === "/api/voice/codex/voices") {
          return Promise.resolve(Response.json({ voices: ["alloy", "sage"] }));
        }
        if (u.pathname === "/api/voice/t3/environments") {
          return Promise.resolve(Response.json({ environments: [{ id: "env-local", name: "Local T3" }] }));
        }
        if (u.pathname === "/api/voice/t3/threads") {
          return Promise.resolve(
            Response.json({
              threads: [{ id: "thread-voice-demo", title: "Voice 3-panel UX polish" }],
            }),
          );
        }
        if (u.pathname === "/api/voice/t3/threads/thread-voice-demo") {
          return Promise.resolve(
            Response.json({
              thread: { id: "thread-voice-demo", title: "Voice 3-panel UX polish" },
              messages: [
                { id: "m1", role: "user", author: "User", text: "Keep Voice chat and T3 thread open side-by-side." },
                { id: "m2", role: "assistant", author: "Coordinator", text: "Three-panel layout and multi-agent auras are active." },
              ],
            }),
          );
        }
        if (u.pathname === "/api/voice/session") {
          const body = JSON.parse(String(init?.body ?? "{}")) as { provider?: string; model?: string; voice?: string };
          const provider = body.provider ?? "grok";
          const wsProto = location.protocol === "https:" ? "wss:" : "ws:";
          return Promise.resolve(
            Response.json({
              session: {
                provider,
                transport: provider === "codex" ? "webrtc" : "websocket",
                url: `${wsProto}//${location.host}/synthetic-voice/${provider}`,
                token: "SYNTHETIC_FIXTURE_TOKEN",
                model: body.model ?? "grok-voice-realtime",
                voice: body.voice ?? "Eve",
              },
            }),
          );
        }
        if (u.pathname === "/api/voice/codex/offer") {
          return Promise.resolve(Response.json({ sdp: "v=0\r\n" }));
        }
      }
      return realFetch(input, init);
    };
    window.fetch = Object.assign(stubFetch, { preconnect: window.fetch.preconnect });

    // Synthetic silent microphone stream + auto-resuming AudioContext for headless Chromium
    if (typeof AudioContext !== "undefined") {
      AudioContext.prototype.resume = async () => {};
    }
    if (!navigator.mediaDevices) {
      Object.defineProperty(navigator, "mediaDevices", { value: {}, configurable: true });
    }
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext();
      return ctx.createMediaStreamDestination().stream;
    };

    // Synthetic WebSocket for Grok and Gemini Live turns
    class FakeVoiceWebSocket extends EventTarget {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;
      readyState = 0;
      url: string;
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onclose: ((ev: CloseEvent) => void) | null = null;
      onerror: ((ev: Event) => void) | null = null;
      private emitted = false;

      constructor(url: string) {
        super();
        this.url = String(url);
        setTimeout(() => {
          this.readyState = 1;
          const ev = new Event("open");
          this.onopen?.(ev);
          this.dispatchEvent(ev);
        }, 20);
      }

      emitJson(payload: unknown) {
        const ev = new MessageEvent("message", { data: JSON.stringify(payload) });
        this.onmessage?.(ev);
        this.dispatchEvent(ev);
      }

      private geminiReplied = false;
      send(data: string) {
        if (this.url.includes("/gemini")) {
          if (!this.emitted) {
            this.emitted = true;
            setTimeout(() => {
              this.emitJson({ setupComplete: {} });
            }, 30);
            return;
          }
          try {
            const parsed = JSON.parse(data) as { clientContent?: { turnComplete?: boolean } };
            if (parsed.clientContent?.turnComplete && !this.geminiReplied) {
              this.geminiReplied = true;
              setTimeout(() => {
                this.emitJson({
                  serverContent: {
                    outputTranscription: { text: "The triangular constellation keeps all three auras crisp and balanced." },
                    turnComplete: true,
                  },
                });
              }, 160);
            }
          } catch {
            // ignore non-JSON frames
          }
          return;
        }
        if (this.emitted) return;
        this.emitted = true;
        const makeSinePcmBase64 = (samples = 9600) => {
          const bytes = new Uint8Array(samples * 2);
          const view = new DataView(bytes.buffer);
          for (let i = 0; i < samples; i++) {
            const val = Math.round(Math.sin((i / 24000) * Math.PI * 2 * 320) * 18000);
            view.setInt16(i * 2, val, true);
          }
          let bin = "";
          for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
          return btoa(bin);
        };
        if (this.url.includes("/grok")) {
          setTimeout(() => {
            this.emitJson({
              type: "conversation.item.input_audio_transcription.completed",
              transcript: "Can you all review the new voice orb visualiser and call flow?",
            });
          }, 80);
          setTimeout(() => {
            this.emitJson({
              type: "response.audio_transcript.delta",
              delta: "Radial bars react to live speech while captions show our provider icons clearly.",
            });
            this.emitJson({
              type: "response.audio.delta",
              delta: makeSinePcmBase64(24000),
            });
          }, 140);
          setTimeout(() => {
            this.emitJson({
              type: "response.audio_transcript.done",
              transcript: "Radial bars react to live speech while captions show our provider icons clearly.",
            });
          }, 1200);
        }
      }

      close() {
        this.readyState = 3;
      }
    }
    Object.assign(window, { WebSocket: FakeVoiceWebSocket });

    // Synthetic RTCPeerConnection for Codex Realtime turns
    class FakeRTCDataChannel extends EventTarget {
      readyState = "open";
      onopen: ((ev: Event) => void) | null = null;
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onclose: ((ev: Event) => void) | null = null;
      private replied = false;
      send(data: string) {
        try {
          const parsed = JSON.parse(data) as { type?: string };
          if (parsed.type === "response.create" && !this.replied) {
            this.replied = true;
            setTimeout(() => {
              const msg = new MessageEvent("message", {
                data: JSON.stringify({
                  type: "response.output_audio_transcript.done",
                  transcript: "And having Voice chat alongside the T3 thread makes tracking work effortless.",
                }),
              });
              this.onmessage?.(msg);
              this.dispatchEvent(msg);
            }, 160);
          }
        } catch {
          // ignore
        }
      }
      close() {
        this.readyState = "closed";
      }
    }
    class FakeRTCPeerConnection extends EventTarget {
      ontrack: ((ev: RTCTrackEvent) => void) | null = null;
      onconnectionstatechange: ((ev: Event) => void) | null = null;
      connectionState = "connected";
      iceGatheringState = "complete";
      localDescription: { type: string; sdp: string } | null = { type: "offer", sdp: "v=0\r\n" };
      private dc = new FakeRTCDataChannel();
      addTrack() {
        return {};
      }
      addTransceiver() {
        return {};
      }
      createDataChannel() {
        setTimeout(() => {
          const ev = new Event("open");
          this.dc.onopen?.(ev);
          this.dc.dispatchEvent(ev);
        }, 40);
        return this.dc;
      }
      async createOffer() {
        return { type: "offer", sdp: "v=0\r\n" };
      }
      async setLocalDescription(desc?: { type: string; sdp: string }) {
        if (desc) this.localDescription = desc;
      }
      async setRemoteDescription() {}
      close() {
        this.connectionState = "closed";
      }
    }
    Object.assign(window, { RTCPeerConnection: FakeRTCPeerConnection });
  };

  const { identifier } = await page.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", {
    source: `(${voiceChatStub.toString()})()`,
  });

  try {
    await open("/voice");
    await waitFor("voice chat panel", 10_000, () =>
      page.eval<boolean>(`!!document.querySelector('[data-slot="voice-chat-panel"]')`),
    );
    await page.eval(`document.querySelector('[data-slot="t3-thread-toggle"]')['click']()`);
    await waitFor("t3 thread panel", 5_000, () =>
      page.eval<boolean>(`!!document.querySelector('[data-slot="voice-t3-panel"]')`),
    );

    // Click Add, tick all 3 saved agents in the room roster popup to join immediately, then close the popup
    await page.eval(`document.querySelector('[data-slot="voice-room-add-button"]')['click']()`);
    await waitFor("voice call modal open", 5_000, () =>
      page.eval<boolean>(`!!document.querySelector('[data-slot="voice-call-modal"]')`),
    );
    await page.eval(`(() => {
      for (const cb of document.querySelectorAll('[data-slot="voice-call-agent-row"] input[type="checkbox"]')) {
        if (!cb.checked) cb['click']();
      }
    })()`);
    await sleep(80);
    await page.eval(`(() => {
      const doneBtn = [...document.querySelectorAll('[data-slot="voice-call-modal"] button')].find(
        (b) => (b.textContent || '').trim() === 'Done',
      );
      if (doneBtn) doneBtn['click']();
    })()`);

    // Wait for active multi-agent orbs (strict single speaker + listening peers) and live caption with provider icon
    await waitFor("active orbs with speaking state and caption icon", 5_000, () =>
      page.eval<boolean>(`(() => {
        const overlays = [...document.querySelectorAll('[data-slot="voice-orb-overlay"]')];
        const states = overlays.map((el) => el.getAttribute('data-orb-state'));
        const hasCaption = !!document.querySelector('[data-slot="voice-caption-provider-icon"]');
        return overlays.length === 3 && states.includes('speaking') && states.includes('listening') && hasCaption;
      })()`),
    );
    await sleep(220);

    const activeOrbCheck = await page.eval<{
      orbCount: number;
      iconCount: number;
      labelCount: number;
      states: string[];
      hasCaptionSpeaker: boolean;
      hasCaptionIcon: boolean;
      hasEndCall: boolean;
      hasAddButton: boolean;
      hasRemoveButton: boolean;
      dockOverlap: boolean;
    }>(`(() => {
      const endBtn = document.querySelector('[data-slot="voice-end-call-button"]');
      const micCtrl = document.querySelector('[data-slot="voice-mic-control"]');
      const addBtn = document.querySelector('[data-slot="voice-room-add-button"]');
      const removeBtn = document.querySelector('[data-slot="voice-room-remove-button"]');
      const endR = endBtn ? endBtn.getBoundingClientRect() : null;
      const micR = micCtrl ? micCtrl.getBoundingClientRect() : null;
      const addR = addBtn ? addBtn.getBoundingClientRect() : null;
      const removeR = removeBtn ? removeBtn.getBoundingClientRect() : null;
      const dockOverlap = Boolean(
        (endR && micR && endR.right > micR.left + 1) ||
        (micR && addR && micR.right > addR.left + 1) ||
        (addR && removeR && addR.right > removeR.left + 1),
      );
      return {
        orbCount: document.querySelectorAll('[data-slot="voice-orb-overlay"]').length,
        iconCount: document.querySelectorAll('[data-slot="voice-orb-icon"]').length,
        labelCount: document.querySelectorAll('[data-slot="voice-orb-label"]').length,
        states: [...document.querySelectorAll('[data-slot="voice-orb-overlay"]')].map((e) => e.getAttribute('data-orb-state') || ''),
        hasCaptionSpeaker: !!document.querySelector('[data-slot="voice-caption-speaker"]'),
        hasCaptionIcon: !!document.querySelector('[data-slot="voice-caption-provider-icon"]'),
        hasEndCall: !!endBtn,
        hasAddButton: !!addBtn,
        hasRemoveButton: !!removeBtn,
        dockOverlap,
      };
    })()`);

    expect(activeOrbCheck.orbCount).toBe(3);
    expect(activeOrbCheck.iconCount).toBe(3);
    expect(activeOrbCheck.labelCount).toBe(3);
    expect(activeOrbCheck.states).toContain("speaking");
    expect(activeOrbCheck.states).toContain("listening");
    expect(activeOrbCheck.states.filter((s) => s === "speaking")).toHaveLength(1);
    expect(activeOrbCheck.hasCaptionSpeaker).toBe(true);
    expect(activeOrbCheck.hasCaptionIcon).toBe(true);
    expect(activeOrbCheck.hasEndCall).toBe(true);
    expect(activeOrbCheck.hasAddButton).toBe(true);
    expect(activeOrbCheck.hasRemoveButton).toBe(false);
    expect(activeOrbCheck.dockOverlap).toBe(false);

    // Live caption must be borderless with transparent background and taller multi-line max-height,
    // and read-aloud highlight must change ONLY text color (zero font-weight, font-size, or padding shift).
    const captionMetrics = await page.eval<{
      hasActive: boolean;
      hasUpcoming: boolean;
      sameTypography: boolean;
      differentColor: boolean;
      borderWidth: string;
      backgroundColor: string;
      maxHeightPx: number;
    }>(`(() => {
      const box = document.querySelector('[data-slot="voice-live-caption"]');
      const active = document.querySelector('[data-slot="voice-caption-active"]');
      const upcoming = document.querySelector('[data-slot="voice-caption-upcoming"]');
      const boxStyle = box ? getComputedStyle(box) : null;
      if (!active || !upcoming) {
        return {
          hasActive: !!active,
          hasUpcoming: !!upcoming,
          sameTypography: false,
          differentColor: false,
          borderWidth: boxStyle?.borderTopWidth ?? '',
          backgroundColor: boxStyle?.backgroundColor ?? '',
          maxHeightPx: boxStyle ? parseFloat(boxStyle.maxHeight) || 0 : 0,
        };
      }
      const a = getComputedStyle(active);
      const u = getComputedStyle(upcoming);
      const sameTypography =
        a.fontWeight === u.fontWeight &&
        a.fontSize === u.fontSize &&
        a.paddingLeft === u.paddingLeft &&
        a.paddingRight === u.paddingRight &&
        a.paddingTop === u.paddingTop &&
        a.paddingBottom === u.paddingBottom &&
        a.marginLeft === u.marginLeft &&
        a.marginRight === u.marginRight &&
        a.borderTopWidth === u.borderTopWidth;
      return {
        hasActive: true,
        hasUpcoming: true,
        sameTypography,
        differentColor: a.color !== u.color,
        borderWidth: boxStyle?.borderTopWidth ?? '',
        backgroundColor: boxStyle?.backgroundColor ?? '',
        maxHeightPx: boxStyle ? parseFloat(boxStyle.maxHeight) || 0 : 0,
      };
    })()`);
    expect(captionMetrics.hasActive).toBe(true);
    expect(captionMetrics.hasUpcoming).toBe(true);
    expect(captionMetrics.sameTypography).toBe(true);
    expect(captionMetrics.differentColor).toBe(true);
    expect(captionMetrics.borderWidth).toBe("0px");
    expect(captionMetrics.backgroundColor).toBe("rgba(0, 0, 0, 0)");
    expect(captionMetrics.maxHeightPx).toBeGreaterThanOrEqual(176);

    if (evidence) {
      await mkdir(evidence, { recursive: true });
      await writeFile(join(evidence, "voice-active-call-orbs-captions.png"), await page.screenshot());
    }

    await waitFor("all chat bubble roles", 5_000, () =>
      page.eval<boolean>(`(() => {
        const panel = document.querySelector('[data-slot="voice-chat-panel"]');
        if (!panel) return false;
        return (
          panel.querySelectorAll('[data-chat-role="system"]').length >= 3 &&
          panel.querySelectorAll('[data-chat-role="user"]').length >= 1 &&
          panel.querySelectorAll('[data-chat-role="assistant"]').length >= 3
        );
      })()`),
    ).catch(async (err) => {
      const diag = await page.eval<unknown>(`(() => {
        const panel = document.querySelector('[data-slot="voice-chat-panel"]');
        const alertEl = document.querySelector('main [role="alert"]');
        return {
          alert: alertEl?.textContent ?? null,
          sys: panel?.querySelectorAll('[data-chat-role="system"]').length ?? 0,
          usr: panel?.querySelectorAll('[data-chat-role="user"]').length ?? 0,
          asst: [...(panel?.querySelectorAll('[data-chat-role="assistant"]') ?? [])].map((e) => e.getAttribute('data-provider')),
          text: panel?.innerText?.slice(0, 500) ?? '',
        };
      })()`);
      throw new Error(`${String(err)} | diag=${JSON.stringify(diag)}`);
    });
    await sleep(250);

    // Click an orb to open the remove popover, capture screenshot, then remove that agent from the call
    await page.eval(`document.querySelector('[data-slot="voice-orb-hit"]')['click']()`);
    await waitFor("orb remove popover", 3_000, () =>
      page.eval<boolean>(`!!document.querySelector('[data-slot="voice-orb-remove"]')`),
    );
    await sleep(100);
    if (evidence) {
      await mkdir(evidence, { recursive: true });
      await writeFile(join(evidence, "voice-orb-remove-popover.png"), await page.screenshot());
    }
    await page.eval(`document.querySelector('[data-slot="voice-orb-remove"]')['click']()`);
    await waitFor("agent removed from call", 3_000, () =>
      page.eval<boolean>(`document.querySelectorAll('[data-slot="voice-orb-overlay"]').length === 2`),
    );

    // Click Add (+) to open the room roster popup while in an active call, create a New Agent, and tick it to join immediately
    await page.eval(`document.querySelector('[data-slot="voice-room-add-button"]')['click']()`);
    await waitFor("room roster modal with 2 joined agents", 3_000, () =>
      page.eval<boolean>(`document.querySelectorAll('[data-slot="voice-call-agent-row"][data-in-call="true"]').length === 2`),
    );
    await page.eval(`document.querySelector('[data-slot="voice-call-new-agent-toggle"]')['click']()`);
    await waitFor("inline new agent form", 3_000, () =>
      page.eval<boolean>(`!!document.querySelector('[data-slot="voice-call-new-agent-form"]')`),
    );
    await page.eval(`document.querySelector('[data-slot="voice-call-save-agent"]')['click']()`);
    await waitFor("new saved agent row appears", 3_000, () =>
      page.eval<boolean>(`document.querySelectorAll('[data-slot="voice-call-agent-row"]').length >= 4`),
    );
    await page.eval(`(() => {
      const unjoined = [...document.querySelectorAll('[data-slot="voice-call-agent-row"][data-in-call="false"] input[type="checkbox"]')];
      const newest = unjoined[unjoined.length - 1];
      if (newest) newest['click']();
    })()`);
    await sleep(80);
    await page.eval(`(() => {
      const doneBtn = [...document.querySelectorAll('[data-slot="voice-call-modal"] button')].find(
        (b) => (b.textContent || '').trim() === 'Done',
      );
      if (doneBtn) doneBtn['click']();
    })()`);
    await waitFor("new agent joined live call", 4_000, () =>
      page.eval<boolean>(`document.querySelectorAll('[data-slot="voice-orb-overlay"]').length === 3`),
    );

    // Click red End Call button and confirm all agents disconnect cleanly back to standby Add button (no Remove button)
    await page.eval(`document.querySelector('[data-slot="voice-end-call-button"]')['click']()`);
    await waitFor("returned to standby after End Call", 4_000, () =>
      page.eval<boolean>(`document.querySelectorAll('[data-slot="voice-orb-overlay"]').length === 0 && !!document.querySelector('[data-slot="voice-room-add-button"]') && !document.querySelector('[data-slot="voice-room-remove-button"]') && !document.querySelector('[data-slot="voice-end-call-button"]')`),
    );

    const chatCheck = await page.eval<{
      systemCentered: boolean;
      userRightAligned: boolean;
      agentsLeftAligned: boolean;
      providers: string[];
      scrollWidth: number;
      clientWidth: number;
    }>(`(() => {
      const panel = document.querySelector('[data-slot="voice-chat-panel"]');
      const pr = panel.getBoundingClientRect();
      const sys = panel.querySelector('[data-chat-role="system"] p');
      const usr = panel.querySelector('[data-chat-role="user"] > div');
      const agents = [...panel.querySelectorAll('[data-chat-role="assistant"]')];
      const sr = sys.getBoundingClientRect();
      const ur = usr.getBoundingClientRect();
      const sysCenterDiff = Math.abs((sr.left + sr.right) / 2 - (pr.left + pr.right) / 2);
      const userLeftGap = ur.left - pr.left;
      const userRightGap = pr.right - ur.right;
      const agentsLeftAligned = agents.every((el) => {
        const br = el.firstElementChild.getBoundingClientRect();
        return (br.left - pr.left) < (pr.right - br.right);
      });
      return {
        systemCentered: sysCenterDiff < 20,
        userRightAligned: userLeftGap > userRightGap + 12,
        agentsLeftAligned,
        providers: agents.map((el) => el.getAttribute('data-provider') || ''),
        scrollWidth: document.documentElement.scrollWidth,
        clientWidth: document.documentElement.clientWidth,
      };
    })()`);

    expect(chatCheck.systemCentered).toBe(true);
    expect(chatCheck.userRightAligned).toBe(true);
    expect(chatCheck.agentsLeftAligned).toBe(true);
    expect(chatCheck.providers).toContain("grok");
    expect(chatCheck.providers).toContain("gemini");
    expect(chatCheck.providers).toContain("codex");
    expect(chatCheck.scrollWidth).toBeLessThanOrEqual(chatCheck.clientWidth);

    if (evidence) {
      await mkdir(evidence, { recursive: true });
      await writeFile(join(evidence, "voice-3panel-chat-bubbles.png"), await page.screenshot());
    }
  } finally {
    await page.send("Page.removeScriptToEvaluateOnNewDocument", { identifier });
  }
}, 60_000);
