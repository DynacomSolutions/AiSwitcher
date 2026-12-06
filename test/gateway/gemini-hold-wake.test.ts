import { describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { GatewayCredentialError } from "../../src/gateway/credentials.ts";
import type { GatewayDeps } from "../../src/gateway/app.ts";
import { MemoryHoldShare } from "../../src/gateway/hold-share.ts";
import { mapGatewayLimitRow } from "../../src/identities/gateway-limits-reader.ts";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { ADMIN, INFO, RETRY, T0, answerBody, limitBody, ok, rig, type Call, type Rig } from "./helpers/gemini-rig.ts";

/**
 * Fake-Google integration tests: the real gateway app runs against a fake Gemini backend, a memory store, a memory shared-hold table and
 * a fake clock. No live call. Gemini hold behaviour (12 Dec 2026 owner order): a real Google quota refusal snoozes one model until
 * Google's reset, and a free probe slot wakes it by one real request. A hold on one model never changes another model or the usage bar.
 */

const MODEL = "gemini-4-neon-medium";
const OTHER = "gemini-4-hydrogen";
const PROBE_MS = 5 * 60_000;
const DAY = 24 * 3_600_000;
const modelOf = (c: Call): string => ((JSON.parse(c.body) as { model: string }).model).replace(/^models\//, "");
const resetStamp = (ms: number) => new Date(ms).toISOString();

const quotaFor = (model: string, meta: Record<string, string> = {}, extra: unknown[] = []) =>
  limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { model, ...meta }), ...extra]);
const underUse = (utilization5h: number, utilizationWeek: number, at = T0): PoolUsage => ({
  status: "live",
  capturedAt: new Date(at).toISOString(),
  windows: [
    { label: "five-hour", utilization: utilization5h, resetsAt: resetStamp(at + 5 * 3_600_000), model: "Gemini" },
    { label: "seven-day", utilization: utilizationWeek, resetsAt: resetStamp(at + 7 * DAY), model: "Gemini" },
  ],
});
/** The downstream answer as the client sees it: status, the headers that carry the contract, and the whole body. */
const wire = async (res: Response) => {
  const headers: Record<string, string> = {};
  for (const [k, v] of [...res.headers.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (k === "retry-after" || k.startsWith("x-ais-") || k === "content-type") headers[k] = v;
  }
  const text = await res.text();
  let body: unknown = text;
  try { body = JSON.parse(text); } catch { /* keep the text */ }
  return { status: res.status, headers, body };
};
const events = (r: Rig, event: string) => r.logs.filter((l) => l.event === event);
const settle = () => Bun.sleep(20);

describe("gemini hold wake: all members dead (credential error, no hold, no probe loop)", () => {
  test("every login dead answers a credential error, sets no hold and never probes", async () => {
    const dead = {
      get: async (_p: string, identity: string) => { throw new GatewayCredentialError("login-dead", "gemini", identity); },
      refreshAfter401: async () => { throw new Error("no refresh in this rig"); },
      markBlocked: async () => undefined,
      loggedOut: async () => true,
    } as unknown as GatewayDeps["creds"];
    const r = await rig(() => ok("must not be sent"), { creds: dead });
    const res = await r.call(MODEL);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(res.status).not.toBe(429);
    expect(r.calls).toHaveLength(0);
    expect(r.state.holdsOf("a", r.clock)).toEqual([]);
    expect(r.state.holdsOf("b", r.clock)).toEqual([]);
    r.clock += 10 * PROBE_MS;
    await r.call(MODEL);
    expect(events(r, "quota_probe")).toHaveLength(0);
    expect(r.calls).toHaveLength(0);
    expect(await wire(res)).toMatchSnapshot();
  });
});

describe("gemini hold wake: Google QUOTA_EXHAUSTED snoozes one model only", () => {
  const cases: Array<[string, Record<string, string>, number]> = [
    ["with quotaResetTimestamp", { quotaResetTimeStamp: resetStamp(T0 + 2 * DAY + 3_831_000) }, T0 + 2 * DAY + 3_831_000],
    ["with quotaResetDelay only", { quotaResetDelay: "7200s" }, T0 + 7_200_000],
  ];
  for (const [name, meta, until] of cases) {
    test(`a per-model refusal ${name} holds that model to Google's reset; another model is served`, async () => {
      const r = await rig((c) => (modelOf(c) === MODEL ? quotaFor(MODEL, meta) : ok("other")), { members: ["a"] });
      r.readings.set("a", underUse(0, 0));
      const first = await r.call(MODEL);
      expect(first.status).toBe(429);
      await settle();
      expect(r.state.holdsOf("a", r.clock)).toEqual([{ kind: "quota", until, reason: "QUOTA_EXHAUSTED", family: MODEL }]);
      const set = events(r, "gemini_hold_set");
      expect(set).toHaveLength(1);
      expect(set[0]).toMatchObject({ member: "a", model: MODEL, scope: "model", fromGoogle: true, reset: resetStamp(until) });
      const second = await r.call(MODEL);
      expect(second.status).toBe(429);
      expect(await second.text()).toContain(resetStamp(until));
      expect(r.calls).toHaveLength(1);
      expect(await answerBody(await r.call(OTHER))).toBe("other");
      expect(await wire(first)).toMatchSnapshot();
    });
  }

  test("a per-model refusal with no reset stamp and no delay still holds that model, with the gateway's default reset", async () => {
    const r = await rig((c) => (modelOf(c) === MODEL ? quotaFor(MODEL) : ok("other")), { members: ["a"] });
    r.readings.set("a", underUse(0, 0));
    const first = await r.call(MODEL);
    expect(first.status).toBe(429);
    await settle();
    expect(r.state.holdsOf("a", r.clock)).toMatchObject([{ kind: "quota", reason: "QUOTA_EXHAUSTED", family: MODEL }]);
    expect(events(r, "gemini_hold_set")[0]).toMatchObject({ model: MODEL, fromGoogle: false, source: "fallback" });
    expect(await answerBody(await r.call(OTHER))).toBe("other");
    expect(await wire(first)).toMatchSnapshot();
  });

  test("a per-minute rate limit is a short hold of at most a minute, never a quota hold", async () => {
    const r = await rig((c) => (modelOf(c) === MODEL ? limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("20s")]) : ok("other")), { members: ["a"] });
    const first = await r.call(MODEL);
    expect(first.status).toBe(429);
    expect(first.headers.get("retry-after")).toBe("20");
    expect(r.state.holdsOf("a", r.clock)).toMatchObject([{ kind: "rate", until: T0 + 20_000 }]);
    // A short rate hold is account-wide for seconds. After it the model is served again.
    r.clock = T0 + 21_000;
    expect(await answerBody(await r.call(MODEL.replace("neon-medium", "neon")))).toBe("other");
    expect(await wire(first)).toMatchSnapshot();
  });
});

describe("gemini hold wake: mixed pool", () => {
  test("a member with headroom serves while another is held for the model", async () => {
    const r = await rig((c, who) => (who === "a" ? quotaFor(MODEL, { quotaResetTimeStamp: resetStamp(T0 + DAY) }) : ok("from b")), { members: ["a", "b"] });
    expect(await answerBody(await r.call(MODEL))).toBe("from b");
    await settle();
    expect(await answerBody(await r.call(MODEL))).toBe("from b");
    expect(r.who()).toEqual(["a", "b", "b"]);
  });
});

describe("gemini hold wake: snooze then wake", () => {
  const stamp = resetStamp(T0 + 2 * DAY);
  /** Google answers a quota refusal with the whole window as its retry delay too (as in production). */
  const longRefusal = () => {
    const res = quotaFor(MODEL, { quotaResetTimeStamp: stamp }, [RETRY(`${2 * 86_400}s`)]);
    res.headers.set("retry-after", String(2 * 86_400));
    return res;
  };

  test("the reset time passes: a probe returns 200, the hold clears and two replicas agree through the shared table", async () => {
    let clock = T0;
    let recovered = false;
    const share = new MemoryHoldShare(() => clock);
    const a = await rig(() => (recovered ? ok("served") : longRefusal()), { members: ["a"], holdShare: share });
    const b = await rig(() => ok("served by b"), { members: ["a"], holdShare: share });
    a.readings.set("a", underUse(0, 0));
    b.readings.set("a", underUse(0, 0));
    expect((await a.call(MODEL)).status).toBe(429);
    await settle();
    expect(await share.list("gemini")).toHaveLength(1);
    expect((await b.call(MODEL)).status).toBe(429);
    expect(b.calls).toHaveLength(0);
    recovered = true;
    clock = T0 + 2 * DAY + 1000;
    a.clock = clock;
    b.clock = clock;
    expect(await answerBody(await a.call(MODEL))).toBe("served");
    await settle();
    expect(await share.list("gemini")).toHaveLength(0);
    expect(await answerBody(await b.call(MODEL))).toBe("served by b");
    expect(a.state.holdsOf("a", clock)).toEqual([]);
    expect(b.state.holdsOf("a", clock)).toEqual([]);
  });

  test("the reset is still in the future: one probe per member per 5 minutes wakes the hold on a 200", async () => {
    let recovered = false;
    const r = await rig(() => (recovered ? ok("woke") : longRefusal()), { members: ["a"] });
    r.readings.set("a", underUse(0, 0));
    expect((await r.call(MODEL)).status).toBe(429);
    await settle();
    // Inside the probe interval: no upstream call, no probe.
    r.clock = T0 + PROBE_MS - 1000;
    expect((await r.call(MODEL)).status).toBe(429);
    expect(r.calls).toHaveLength(1);
    expect(events(r, "quota_probe")).toHaveLength(0);
    // The probe slot is free (also past the Retry-After cap): one probe goes upstream and is refused again, which renews the hold.
    r.clock = T0 + PROBE_MS + 20 * 60_000;
    expect((await r.call(MODEL)).status).toBe(429);
    await settle();
    expect(r.calls).toHaveLength(2);
    expect(events(r, "quota_probe")).toHaveLength(1);
    // A second request in the same interval does not probe again.
    expect((await r.call(MODEL)).status).toBe(429);
    expect(r.calls).toHaveLength(2);
    // Google serves again before its reset time: the next probe gets a 200 and clears the hold.
    recovered = true;
    r.clock += 16 * 60_000; // the Retry-After of the last refusal counts for 15 minutes at most
    expect(await answerBody(await r.call(MODEL))).toBe("woke");
    expect(events(r, "quota_probe")).toHaveLength(2);
    expect(events(r, "gemini_hold_cleared")).toHaveLength(1);
    expect(r.state.holdsOf("a", r.clock)).toEqual([]);
    expect(await answerBody(await r.call(MODEL))).toBe("woke");
  });

  test("stale marker: a reset days away and a Retry-After of days still get a probe within 15 minutes of the last refusal", async () => {
    let recovered = false;
    const r = await rig(() => (recovered ? ok("woke") : longRefusal()), { members: ["a"] });
    r.readings.set("a", underUse(0, 0));
    expect((await r.call(MODEL)).status).toBe(429);
    await settle();
    expect(r.state.holdsOf("a", r.clock)).toMatchObject([{ kind: "quota", until: T0 + 2 * DAY }]);
    recovered = true;
    r.clock = T0 + 15 * 60_000 + 1000;
    expect(await answerBody(await r.call(MODEL))).toBe("woke");
    expect(events(r, "quota_probe")).toHaveLength(1);
    expect(r.state.holdsOf("a", r.clock)).toEqual([]);
  });

  test("a hold held by a replica that imported it also wakes (the shared marker case)", async () => {
    let clock = T0;
    let recovered = false;
    const share = new MemoryHoldShare(() => clock);
    const a = await rig(() => longRefusal(), { members: ["a"], holdShare: share });
    const b = await rig(() => (recovered ? ok("woke on b") : longRefusal()), { members: ["a"], holdShare: share });
    expect((await a.call(MODEL)).status).toBe(429);
    await settle();
    expect((await b.call(MODEL)).status).toBe(429);
    expect(b.calls).toHaveLength(0);
    recovered = true;
    clock = T0 + 30 * 60_000;
    a.clock = clock;
    b.clock = clock;
    expect(await answerBody(await b.call(MODEL))).toBe("woke on b");
    expect(events(b, "quota_probe")).toHaveLength(1);
    await settle();
    expect(await share.list("gemini")).toHaveLength(0);
  });

  test("a hold on one model never holds another model, and a probe never goes out for a model with no hold", async () => {
    const r = await rig((c) => (modelOf(c) === MODEL ? longRefusal() : ok("other")), { members: ["a"] });
    expect((await r.call(MODEL)).status).toBe(429);
    await settle();
    for (let i = 0; i < 3; i++) {
      expect(await answerBody(await r.call(OTHER))).toBe("other");
      r.clock += PROBE_MS;
    }
    expect(r.calls.filter((c) => modelOf(c) === OTHER)).toHaveLength(3);
  });
});

describe("gemini hold wake: headroom and reserve", () => {
  test("a member under the reserve serves; at or above it the request is refused with no-headroom and no hold is set", async () => {
    const rejections: string[] = [];
    const r = await rig(() => ok("served"), { members: ["a"], app: { reservePercent: 80 }, rejections });
    r.readings.set("a", underUse(79, 10));
    expect(await answerBody(await r.call(MODEL))).toBe("served");
    r.readings.set("a", underUse(80, 10));
    const refused = await r.call(MODEL);
    expect(refused.status).toBe(429);
    expect(rejections).toContain("no_headroom");
    expect(r.calls).toHaveLength(1);
    expect(r.state.holdsOf("a", r.clock)).toEqual([]);
    expect(events(r, "gemini_hold_set")).toHaveLength(0);
    expect(await wire(refused)).toMatchSnapshot();
  });
});

describe("gemini hold wake: the usage bar is not touched by a hold", () => {
  const bars = (rows: Array<Record<string, unknown>>) =>
    (rows[0]!.windows as Array<{ label: string; utilization: number }>).map((w) => [w.label, w.utilization]);

  test("gemini-5h and gemini-weekly show the reading's percentages, with and without a per-model hold", async () => {
    for (const [five, week] of [[0, 0], [37, 12], [100, 100]] as const) {
      const r = await rig((c) => (modelOf(c) === MODEL ? quotaFor(MODEL, { quotaResetTimeStamp: resetStamp(T0 + DAY) }) : ok("x")), { members: ["a"] });
      r.readings.set("a", underUse(five, week));
      expect((await r.call(MODEL)).status).toBeGreaterThanOrEqual(400);
      await settle();
      r.readings.set("a", underUse(five, week));
      const admin = createAdminApp({
        store: r.store,
        adminToken: ADMIN,
        now: () => new Date(r.clock),
        poolMembers: async (p) => (p === "gemini" ? ["a"] : []),
        usageFor: async (_p, identity) => r.readings.get(identity),
        holdsFor: async (_p, identity) => r.state.holdRowsOf(identity, r.clock),
      });
      const res = await admin.request("http://admin.test/limits?provider=gemini", { headers: { authorization: `Bearer ${ADMIN}` } });
      const rows = ((await res.json()) as { limits: Array<Record<string, unknown>> }).limits;
      expect(bars(rows)).toEqual([["five-hour", five], ["seven-day", week]]);
      // The console maps the same row: the percentage is the reading's, and the hold is a separate list.
      const mapped = mapGatewayLimitRow({ provider: "gemini", identity: "a", ...rows[0]! })!;
      expect(mapped.windows.map((w) => w.usedPercent)).toEqual([five, week]);
      if (five < 80) expect(JSON.stringify(rows[0])).toContain(MODEL); // at or above the reserve nothing goes upstream, so no hold exists
    }
  });
});
