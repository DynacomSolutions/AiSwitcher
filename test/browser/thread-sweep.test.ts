import { describe, expect, test } from "bun:test";
import type { CallRequest, CallResult } from "../../src/browser/protocol.ts";
import type { BrowserBinding } from "../../src/browser/types.ts";
import { stableChatId } from "../../src/browser/chat-id.ts";
import { decide, fetchT3, runThreadSweep, sweepConfigFromEnv, type SweepConfig, type T3View } from "../../src/gateway/browser/thread-sweep.ts";

const NOW = Date.parse("2026-12-14T12:00:00Z");
const cfg: SweepConfig = { t3Urls: ["http://t3-a/threads", "http://t3-b/threads"], idleMs: 7_200_000, intervalMs: 3_600_000, dryRun: false };
const ago = (s: number): string => new Date(NOW - s * 1000).toISOString();
const view = (threads: Array<{ id: string; state: string; since: string }>, capped = false): T3View => ({ open: new Map(threads.map((t) => [t.id, t])), capped });

describe("decide", () => {
  test("active thread is kept, idle past 2 h is closed, short idle is kept", () => {
    const v = view([{ id: "run", state: "running", since: ago(99999) }, { id: "old", state: "idle", since: ago(8000) }, { id: "new", state: "idle", since: ago(600) }]);
    expect(decide("run", v, NOW, cfg.idleMs).keep).toBe(true);
    expect(decide("old", v, NOW, cfg.idleMs).keep).toBe(false);
    expect(decide("new", v, NOW, cfg.idleMs).keep).toBe(true);
  });
  test("absent thread is closed, unless the list is capped", () => {
    expect(decide("gone", view([]), NOW, cfg.idleMs).keep).toBe(false);
    expect(decide("gone", view([], true), NOW, cfg.idleMs).keep).toBe(true);
  });
});

function fakeHub(roots: string[]) {
  const calls: CallRequest[] = [];
  const b = { name: "chrome-a" } as BrowserBinding;
  return {
    calls,
    hub: {
      connected: () => [b],
      call: async (_n: string, req: CallRequest): Promise<CallResult> => {
        calls.push(req);
        const text = req.tool === "sweep_list" ? JSON.stringify({ roots: roots.map((root) => ({ root, sessions: 1, tabs: 1 })) }) : JSON.stringify({ sessionsEnded: 1 });
        return { id: req.id, ok: true, content: [{ type: "text", text }] };
      },
    },
  };
}
const t3Fetch = (threads: unknown, ok = true): typeof fetch => (async () => new Response(JSON.stringify({ threads }), { status: ok ? 200 : 500 })) as unknown as typeof fetch;

describe("runThreadSweep", () => {
  test("closes only the dead root and keeps the active one", async () => {
    const h = fakeHub(["active", "settled"]);
    const out = await runThreadSweep(h.hub, cfg, { now: () => NOW, log: () => {}, fetchFn: t3Fetch([{ id: "active", state: "running", since: ago(10) }]) });
    expect(out.ended).toBe(1);
    expect(h.calls.filter((c) => c.tool === "sweep_end").map((c) => c.args.root)).toEqual(["settled"]);
  });
  test("T3 unreachable: skips and closes nothing", async () => {
    const h = fakeHub(["settled"]);
    const out = await runThreadSweep(h.hub, cfg, { now: () => NOW, log: () => {}, fetchFn: t3Fetch([], false) });
    expect(out.result).toBe("skipped");
    expect(h.calls.some((c) => c.tool === "sweep_end")).toBe(false);
  });
  test("dry run closes nothing", async () => {
    const h = fakeHub(["settled"]);
    await runThreadSweep(h.hub, { ...cfg, dryRun: true }, { now: () => NOW, log: () => {}, fetchFn: t3Fetch([]) });
    expect(h.calls.some((c) => c.tool === "sweep_end")).toBe(false);
  });
});

describe("sweepConfigFromEnv", () => {
  test("is off without URLs and reads the limits", () => {
    expect(sweepConfigFromEnv({})).toBeUndefined();
    const d = sweepConfigFromEnv({ BROWSER_SWEEP_T3_URLS: "http://a" })!;
    expect(d.idleMs).toBe(1_800_000);
    expect(d.intervalMs).toBe(600_000);
    const c = sweepConfigFromEnv({ BROWSER_SWEEP_T3_URLS: "http://a, http://b", BROWSER_SWEEP_IDLE_SECONDS: "60" })!;
    expect(c.t3Urls).toEqual(["http://a", "http://b"]);
    expect(c.idleMs).toBe(60_000);
  });
});

describe("fetchT3 keys", () => {
  test("a long thread id with % is keyed by the digest the tab group holds", async () => {
    const long = "thread:delegated-task:command%3Amcp%3A1297b160-1012-4b41-a5e6-554bbe1be9c0%3Adelegate-task%3A6830f3ac-406f-4a9e-aa6a-6a4a1c4e89a4";
    const fetchFn = (async () => new Response(JSON.stringify({ threads: [{ id: long, state: "running" }, { id: "plain-id-1", state: "idle" }] }))) as unknown as typeof fetch;
    const view = await fetchT3(["http://t3"], fetchFn);
    const key = stableChatId({ T3CODE_THREAD_ID: long }) as string;
    expect(key.startsWith("t3h:")).toBe(true);
    expect(view.open.has(key)).toBe(true);
    expect(view.open.has("plain-id-1")).toBe(true);
    expect(decide(key, view, Date.now(), 7_200_000).keep).toBe(true);
  });
});
