import { describe, expect, test } from "bun:test";
import type { PanelStatus } from "../src/shared/panel.ts";
import { viewFor } from "../src/sidepanel/sidepanel.ts";
import { hexForIdentity, OverlayUi } from "../src/background/ui.ts";
import type { Scripting } from "../src/background/ui.ts";

function fakeScripting(opts: { missing?: boolean; slowMs?: number; fail?: boolean } = {}) {
  const calls: Array<{ tabId: number; method: string; arg: unknown }> = [];
  let injected = 0;
  let present = !opts.missing;
  const s: Scripting = {
    async call(tabId, method, arg) {
      if (opts.fail) throw new Error("Cannot access chrome:// pages");
      if (!present) return "missing";
      calls.push({ tabId, method, arg });
      if (opts.slowMs) await new Promise(r => setTimeout(r, opts.slowMs));
      return "ok";
    },
    async inject() { injected++; present = true; },
  };
  return { s, calls, injected: () => injected, navigate: () => { present = false; } };
}
const session = { id: "s", identity: "dyn", label: "dyn / s" };

describe("OverlayUi", () => {
  test("injects once when the page has no overlay, then marks with the identity colour", async () => {
    const f = fakeScripting({ missing: true });
    const ui = new OverlayUi(f.s);
    await ui.markControlled(4, session);
    await ui.markControlled(4, session);
    expect(f.injected()).toBe(1);
    expect(f.calls[0]).toMatchObject({ tabId: 4, method: "mark", arg: { identity: "dyn", color: hexForIdentity("dyn") } });
  });

  test("beforeAction is capped at 350 ms and honours the abort signal", async () => {
    const f = fakeScripting({ slowMs: 2000 });
    const ui = new OverlayUi(f.s);
    await ui.markControlled(4, session);
    const t0 = Date.now();
    await ui.beforeAction(4, { x: 1, y: 2, kind: "click", sessionId: "s" });
    const took = Date.now() - t0;
    expect(took).toBeGreaterThanOrEqual(300);
    expect(took).toBeLessThan(700);
    const ac = new AbortController();
    const t1 = Date.now();
    const p = ui.beforeAction(4, { x: 1, y: 2, kind: "click", sessionId: "s" }, ac.signal);
    setTimeout(() => ac.abort(), 20);
    await p;
    expect(Date.now() - t1).toBeLessThan(200);
    const pre = new AbortController();
    pre.abort();
    const n = f.calls.length;
    await ui.beforeAction(4, { x: 1, y: 2, kind: "click", sessionId: "s" }, pre.signal);
    expect(f.calls.length).toBe(n);
  });

  test("unmark and unmarkAll clear only marked tabs and never inject", async () => {
    const f = fakeScripting({ missing: true });
    const ui = new OverlayUi(f.s);
    await ui.unmark(9);
    expect(f.calls).toHaveLength(0);
    await ui.markControlled(1, session);
    await ui.markControlled(2, session);
    await ui.unmarkAll();
    expect(f.calls.filter(c => c.method === "unmark").map(c => c.tabId).sort()).toEqual([1, 2]);
    expect(ui.has(1)).toBe(false);
    expect(f.injected()).toBe(1);
  });

  test("scripting failures (chrome:// pages) are swallowed", async () => {
    const ui = new OverlayUi(fakeScripting({ fail: true }).s);
    await ui.markControlled(1, session);
    await ui.beforeAction(1, { x: 0, y: 0, kind: "hover", sessionId: "s" });
    await ui.unmarkAll();
  });
});

describe("OverlayUi per-session cursors", () => {
  const a = { id: "a", identity: "dyn", label: "Chat A", color: "#f97316" };
  const b = { id: "b", identity: "dyn", label: "Chat B", color: "#22c55e" };

  test("OverlayUi keeps two sessions on one tab and markedTabs works for each", async () => {
    const ui = new OverlayUi(fakeScripting().s);
    await ui.markControlled(1, a);
    await ui.markControlled(1, b);
    await ui.markControlled(2, a);
    expect(ui.markedTabs("a").sort()).toEqual([1, 2]);
    expect(ui.markedTabs("b")).toEqual([1]);
    expect(ui.has(1)).toBe(true);
  });

  test("beforeAction moves the acting session's cursor even after another session was marked last", async () => {
    const f = fakeScripting();
    const ui = new OverlayUi(f.s);
    await ui.markControlled(1, a);
    await ui.markControlled(1, b);
    await ui.beforeAction(1, { x: 1, y: 2, kind: "click", sessionId: "a" });
    const act = f.calls.filter(c => c.method === "action").at(-1)!;
    expect(act.arg).toMatchObject({ sessionId: "a", color: "#f97316", tag: "Chat A" });
    await ui.beforeAction(1, { x: 1, y: 2, kind: "click", sessionId: "b" });
    expect(f.calls.filter(c => c.method === "action").at(-1)!.arg).toMatchObject({ sessionId: "b", color: "#22c55e", tag: "Chat B" });
    const n = f.calls.length;
    await ui.beforeAction(1, { x: 1, y: 2, kind: "click", sessionId: "gone" });
    expect(f.calls.length).toBe(n);
  });

  test("unmarkSession removes one session and keeps the other marked", async () => {
    const f = fakeScripting();
    const ui = new OverlayUi(f.s);
    await ui.markControlled(1, a);
    await ui.markControlled(1, b);
    await ui.unmarkSession(1, "b");
    expect(f.calls.filter(c => c.method === "unmark").map(c => c.arg)).toEqual([{ sessionId: "b" }]);
    expect(ui.markedTabs("a")).toEqual([1]);
    expect(ui.markedTabs("b")).toEqual([]);
    expect(ui.has(1)).toBe(true);
    await ui.unmarkSession(1, "a");
    expect(ui.has(1)).toBe(false);
  });

  test("a session with no colour falls back to the identity colour (external agents unchanged)", async () => {
    const f = fakeScripting();
    const ui = new OverlayUi(f.s);
    await ui.markControlled(1, session);
    expect(f.calls[0]!.arg).toMatchObject({ sessionId: "s", color: hexForIdentity("dyn"), tag: "dyn" });
  });

  test("refresh re-marks every session still active on the tab", async () => {
    const f = fakeScripting();
    const ui = new OverlayUi(f.s, () => 0);
    await ui.markControlled(1, a);
    await ui.markControlled(1, b);
    await ui.refresh(1);
    const marks = f.calls.filter(c => c.method === "mark").slice(2).map(c => (c.arg as { sessionId: string }).sessionId).sort();
    expect(marks).toEqual(["a", "b"]);
  });
});

describe("side panel view", () => {
  const base: PanelStatus = { status: "connected", paused: false, inflight: 0, signedIn: true, sessions: [] };
  test("paused shows Resume as the primary action", () => {
    const v = viewFor({ ...base, paused: true });
    expect(v.title).toBe("Paused");
    expect(v.actions).toEqual([{ label: "Resume", send: "ais-resume", kind: "primary" }]);
  });
  test("connected offers Pause all and Stop; signed out offers sign in", () => {
    expect(viewFor(base).actions.map(a => a.label)).toEqual(["Pause all", "Stop"]);
    expect(viewFor({ ...base, signedIn: false, status: "idle" })).toMatchObject({ chip: "Not connected", title: "Connect this browser", actions: [] });
  });
  test("pause beats reconnecting so a stopped profile never looks usable", () => {
    expect(viewFor({ ...base, status: "reconnecting", paused: true }).chip).toBe("Paused");
  });
});

describe("OverlayUi session end and races", () => {
  test("refresh after the idle window neither redraws nor keeps the entry; activity extends it", async () => {
    const f = fakeScripting();
    let t = 0;
    const ui = new OverlayUi(f.s, () => t);
    await ui.markControlled(3, session);
    t = 80_000;
    await ui.refresh(3);
    expect(f.calls.filter(c => c.method === "mark")).toHaveLength(2);
    await ui.beforeAction(3, { x: 1, y: 1, kind: "click", sessionId: "s" });
    t = 80_000 + 89_000;
    await ui.refresh(3);
    expect(f.calls.filter(c => c.method === "mark")).toHaveLength(3);
    t += 91_000;
    await ui.refresh(3);
    expect(f.calls.filter(c => c.method === "mark")).toHaveLength(3);
    expect(ui.has(3)).toBe(false);
  });

  test("an unmark that lands during injection wins: no second mark or action call", async () => {
    const f = fakeScripting({ missing: true });
    const ui = new OverlayUi(f.s);
    const inject = f.s.inject;
    f.s.inject = async tabId => { await inject(tabId); await ui.unmark(tabId); };
    await ui.markControlled(5, session);
    expect(f.calls.filter(c => c.method === "mark")).toHaveLength(0);
    const f2 = fakeScripting({ missing: true });
    const ui2 = new OverlayUi(f2.s);
    await ui2.markControlled(6, session);
    f2.navigate(); // the page navigated: overlay gone, next call must re-inject
    f2.s.inject = async () => { await ui2.unmark(6); };
    await ui2.beforeAction(6, { x: 1, y: 1, kind: "click", sessionId: "s" });
    expect(f2.calls.filter(c => c.method === "action")).toHaveLength(0);
  });

  test("an unmarkSession during injection wins for that session only", async () => {
    const f = fakeScripting({ missing: true });
    const ui = new OverlayUi(f.s);
    const other = { id: "o", identity: "dyn", label: "Other", color: "#22c55e" };
    await ui.markControlled(7, other);
    const inject = f.s.inject;
    f.s.inject = async tabId => { await inject(tabId); await ui.unmarkSession(tabId, "s"); };
    f.navigate();
    await ui.markControlled(7, session);
    expect(f.calls.filter(c => c.method === "mark" && (c.arg as { sessionId: string }).sessionId === "s")).toHaveLength(0);
    expect(ui.markedTabs("o")).toEqual([7]);
  });

  test("an empty chat label falls back to the identity for the tag", async () => {
    const f = fakeScripting();
    const ui = new OverlayUi(f.s);
    await ui.markControlled(1, { id: "c", identity: "dyn", label: "  ", color: "#f97316" });
    expect(f.calls[0]!.arg).toMatchObject({ tag: "dyn" });
  });

  test("suspend and restore reach only marked tabs and are capped at 150 ms", async () => {
    const f = fakeScripting({ slowMs: 2000 });
    const ui = new OverlayUi(f.s);
    await ui.suspend(1);
    expect(f.calls).toHaveLength(0);
    await ui.markControlled(1, session);
    const t0 = Date.now();
    await ui.suspend(1);
    await ui.restore(1);
    expect(Date.now() - t0).toBeLessThan(500);
    expect(f.calls.map(c => c.method)).toEqual(["mark", "suspend", "restore"]);
  });
});

import { updateView } from "../src/sidepanel/sidepanel.ts";
describe("side panel updates card", () => {
  const u = { running: "0.5.45", auto: true };
  test("states", () => {
    expect(updateView({ ...u, latest: "0.5.46" })).toMatchObject({ canUpdate: true, text: "Version 0.5.46 is available." });
    expect(updateView({ ...u, latest: "0.5.45" })).toMatchObject({ canUpdate: false, text: "Up to date." });
    expect(updateView({ ...u, hostMissing: true }).text).toContain("Run ais update once");
    expect(updateView({ ...u, updating: true })).toMatchObject({ canUpdate: false, canCheck: false });
    expect(updateView({ ...u, waitingForIdle: true }).text).toContain("restarts when");
    expect(updateView({ ...u, error: "HTTP 503" }).tone).toBe("bad");
    expect(updateView(u).text).toBe("Not checked yet.");
    expect(updateView({ ...u, checking: true })).toMatchObject({ text: "Checking for updates...", canUpdate: false, canCheck: false });
    expect(updateView({ ...u, latest: "0.5.46", error: "Update to 0.5.46 did not install" })).toMatchObject({ tone: "bad", canUpdate: true, canCheck: true });
  });
});
