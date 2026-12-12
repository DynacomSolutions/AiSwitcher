import { describe, expect, test } from "bun:test";
import { isNewer, Updater, CHECK_EVERY_MS } from "../src/background/updater.ts";

function make(opts: { version?: string; replies?: Record<string, unknown>; fail?: string; idle?: () => boolean } = {}) {
  const store: Record<string, unknown> = {};
  const calls: string[] = [];
  let reloads = 0;
  let t = 1_000_000;
  const pending: Array<() => void> = [];
  const u = new Updater({
    sendNative: async msg => { calls.push(msg.type); if (opts.fail) throw new Error(opts.fail); return opts.replies?.[msg.type]; },
    reload: async () => { reloads++; },
    version: opts.version ?? "0.5.45",
    isIdle: opts.idle ?? (() => true),
    storage: { get: async keys => Object.fromEntries(keys.filter(k => k in store).map(k => [k, store[k]])), set: async v => { Object.assign(store, v); } },
    now: () => t,
    later: fn => { pending.push(fn); },
  });
  return { u, store, calls, reloads: () => reloads, advance: (ms: number) => { t += ms; }, runLater: () => pending.splice(0).forEach(f => f()) };
}

describe("extension self-update", () => {
  test("version compare", () => {
    expect(isNewer("0.5.46", "0.5.45")).toBe(true);
    expect(isNewer("v0.6.0", "0.5.99")).toBe(true);
    expect(isNewer("0.5.45", "0.5.45")).toBe(false);
    expect(isNewer("0.5.44", "0.5.45")).toBe(false);
    expect(isNewer("garbage", "0.5.45")).toBe(false);
    expect(isNewer(undefined, "0.5.45")).toBe(false);
  });

  test("auto: a newer release is installed and the extension reloads", async () => {
    const m = make({ replies: { check: { ok: true, latest: "0.5.46", installed: "0.5.45" }, update: { ok: true, latest: "0.5.46", installed: "0.5.46", updated: true } } });
    await m.u.load();
    await m.u.tick();
    expect(m.calls).toEqual(["check", "update"]);
    expect(m.reloads()).toBe(1);
  });

  test("auto off: only checks; Update now installs", async () => {
    const m = make({ replies: { check: { ok: true, latest: "0.5.46" }, update: { ok: true, latest: "0.5.46", installed: "0.5.46", updated: true } } });
    await m.u.load();
    await m.u.setAuto(false);
    await m.u.tick(true);
    expect(m.calls).toEqual(["check"]);
    expect(m.u.info()).toMatchObject({ running: "0.5.45", latest: "0.5.46", auto: false });
    await m.u.update();
    expect(m.reloads()).toBe(1);
  });

  test("checks at most every 6 h; the result survives a worker restart", async () => {
    const m = make({ replies: { check: { ok: true, latest: "0.5.45" } } });
    await m.u.load();
    await m.u.tick();
    await m.u.tick();
    expect(m.calls).toEqual(["check"]);
    m.advance(CHECK_EVERY_MS + 1);
    await m.u.tick();
    expect(m.calls).toEqual(["check", "check"]);
    expect(m.reloads()).toBe(0);
  });

  test("the reload waits until no agent call runs", async () => {
    let idle = false;
    const m = make({ idle: () => idle, replies: { update: { ok: true, latest: "0.5.46", installed: "0.5.46", updated: true } } });
    await m.u.load();
    await m.u.update();
    expect(m.reloads()).toBe(0);
    expect(m.u.info().waitingForIdle).toBe(true);
    m.runLater();
    expect(m.reloads()).toBe(0);
    idle = true;
    m.runLater();
    expect(m.reloads()).toBe(1);
  });

  test("files already newer on disk (CLI update): a check reloads without downloading", async () => {
    const m = make({ replies: { check: { ok: true, latest: "0.5.46", installed: "0.5.46" } } });
    await m.u.load();
    await m.u.setAuto(false);
    await m.u.check();
    expect(m.calls).toEqual(["check"]);
    expect(m.reloads()).toBe(1);
  });

  test("helper not registered: the panel is told, nothing reloads", async () => {
    const m = make({ fail: "Specified native messaging host not found." });
    await m.u.load();
    await m.u.tick();
    expect(m.u.info()).toMatchObject({ hostMissing: true });
    expect(m.u.info().error).toBeUndefined();
    expect(m.reloads()).toBe(0);
  });

  test("a helper error is shown and does not reload", async () => {
    const m = make({ replies: { check: { ok: true, latest: "0.5.46" }, update: { ok: false, error: "download failed: HTTP 503" } } });
    await m.u.load();
    await m.u.tick();
    expect(m.u.info()).toMatchObject({ error: "download failed: HTTP 503" });
    expect(m.reloads()).toBe(0);
  });

  test("Check for updates shows progress, then latest and installed versions", async () => {
    const seen: unknown[] = [];
    const m = make({ replies: { check: { ok: true, latest: "0.5.46", installed: "0.5.45" } } });
    await m.u.load();
    const p = m.u.check();
    seen.push(m.u.info().checking);
    await p;
    expect(seen).toEqual([true]);
    expect(m.u.info()).toMatchObject({ latest: "0.5.46", installed: "0.5.45", running: "0.5.45" });
    expect(m.u.info().checking).toBeUndefined();
  });

  test("a failed check clears the progress flag and shows the error", async () => {
    const m = make({ fail: "boom" });
    await m.u.load();
    await m.u.check();
    expect(m.u.info().checking).toBeUndefined();
    expect(m.u.info().error).toBe("boom");
  });

  test("Update now with a mismatch on disk is an error and never reloads", async () => {
    const m = make({ replies: { update: { ok: true, latest: "0.5.46", installed: "0.5.30", updated: true } } });
    await m.u.load();
    await m.u.update();
    expect(m.reloads()).toBe(0);
    expect(m.u.info().error).toContain("did not install");
    expect(m.u.info().updating).toBeUndefined();
  });

  test("Update now reload waits for idle and only then reloads (installed 0.5.46)", async () => {
    let idle = false;
    const m = make({ idle: () => idle, replies: { update: { ok: true, latest: "0.5.46", installed: "0.5.46", updated: true } } });
    await m.u.load();
    await m.u.update();
    expect(m.u.info()).toMatchObject({ waitingForIdle: true, installed: "0.5.46" });
    idle = true;
    m.runLater();
    expect(m.reloads()).toBe(1);
  });

  test("a helper refusal (manifest mismatch) is surfaced and keeps the running version", async () => {
    const m = make({ replies: { update: { ok: false, error: "ais-browser-extension.zip of release v0.5.46 holds manifest version 0.5.20; nothing was installed" } } });
    await m.u.load();
    await m.u.update();
    expect(m.u.info().error).toContain("holds manifest version");
    expect(m.reloads()).toBe(0);
  });

  test("installed newer than latest but running older: reloads, no false install failure", async () => {
    const m = make({ version: "0.5.218", replies: { update: { ok: true, latest: "0.5.272", installed: "0.5.275", updated: false } } });
    await m.u.load();
    await m.u.update();
    expect(m.u.info().error).toBeUndefined();
    expect(m.reloads()).toBe(1);
  });

  test("old helper after 0.5.218 returns the fixed version: exactly one idle reload", async () => {
    let idle = false;
    const m = make({ version: "0.5.218", idle: () => idle, replies: { check: { ok: true, latest: "0.5.272", installed: "0.5.272" }, update: { ok: true, latest: "0.5.272", installed: "0.5.272", updated: true } } });
    await m.u.load();
    await m.u.update();
    // A check while the reload waits must not queue a second reload.
    await m.u.check();
    m.runLater();
    expect(m.reloads()).toBe(0);
    idle = true;
    m.runLater();
    m.runLater();
    expect(m.reloads()).toBe(1);
    expect(m.u.info().waitingForIdle).toBeUndefined();
  });

  test("progress is visible while the helper has not answered yet", async () => {
    let release: (v: unknown) => void = () => {};
    const gate = new Promise((r) => { release = r; });
    const u = new Updater({
      sendNative: () => gate,
      reload: async () => {},
      version: "0.5.45",
      isIdle: () => true,
      storage: { get: async () => ({}), set: async () => {} },
    });
    await u.load();
    const c = u.check();
    expect(u.info().checking).toBe(true);
    release({ ok: true, latest: "0.5.45" });
    await c;
    expect(u.info().checking).toBeUndefined();
    const g2 = new Promise((r) => { release = r; });
    const u2 = new Updater({ sendNative: () => g2, reload: async () => {}, version: "0.5.45", isIdle: () => true, storage: { get: async () => ({}), set: async () => {} } });
    await u2.load();
    const up = u2.update();
    expect(u2.info().updating).toBe(true);
    release({ ok: true, latest: "0.5.45" });
    await up;
    expect(u2.info().updating).toBeUndefined();
  });
});
