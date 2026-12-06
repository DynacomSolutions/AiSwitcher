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
 * a fake clock. No live call. Gemini hold behaviour (owner order, 6 Dec 2026): a real Google quota refusal snoozes one model until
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

  test("the replica that set the hold wakes it, and a replica that imported it then serves (shared table)", async () => {
    let clock = T0;
    let recovered = false;
    const share = new MemoryHoldShare(() => clock);
    const setter = await rig(() => (recovered ? ok("woke on setter") : longRefusal()), { members: ["a"], holdShare: share });
    const importer = await rig(() => ok("served by importer"), { members: ["a"], holdShare: share });
    expect((await setter.call(MODEL)).status).toBe(429);
    await settle();
    expect((await importer.call(MODEL)).status).toBe(429);
    expect(importer.calls).toHaveLength(0);
    recovered = true;
    clock = T0 + 20 * 60_000;
    setter.clock = clock;
    importer.clock = T0 + 60_000; // inside the importer's own probe interval: only the shared table can free it
    expect(await answerBody(await setter.call(MODEL))).toBe("woke on setter");
    expect(events(setter, "quota_probe")).toHaveLength(1);
    await settle();
    expect(await share.list("gemini")).toHaveLength(0);
    await importer.call(MODEL); // starts the table read, answered from the old hold
    await settle();
    expect(await answerBody(await importer.call(MODEL))).toBe("served by importer");
  });

  test("a quota refusal that names no model, with a Retry-After of days and a 0% bar, probes from +16 minutes on", async () => {
    let recovered = false;
    const familyRefusal = () => {
      const res = limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { quotaResetTimeStamp: stamp })]);
      res.headers.set("retry-after", String(2 * 86_400));
      return res;
    };
    const r = await rig(() => (recovered ? ok("woke") : familyRefusal()), { members: ["a"] });
    r.readings.set("a", underUse(0, 0));
    const first = await r.call(MODEL);
    expect(first.status).toBe(429);
    await settle();
    r.readings.set("a", underUse(0, 0, r.clock + 1000));
    expect(await wire(await r.call(MODEL))).toMatchSnapshot("family scope while snoozed");
    // Google still refuses at +16 min: the probe goes out and renews the hold, one probe for the interval.
    r.clock = T0 + 16 * 60_000;
    r.readings.set("a", underUse(0, 0, r.clock));
    expect((await r.call(MODEL)).status).toBe(429);
    await settle();
    expect(r.calls).toHaveLength(2); // the first refusal and one probe
    // Google recovers: every later wake-up point serves within 16 minutes of the last refusal.
    recovered = true;
    r.clock += 16 * 60_000;
    r.readings.set("a", underUse(0, 0, r.clock));
    expect(await answerBody(await r.call(MODEL))).toBe("woke");
    expect(r.state.holdsOf("a", r.clock)).toEqual([]);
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
      // The gateway row's aggregate windows are never console bars; the console shows the per-model quota of the row.
      expect(mapGatewayLimitRow({ provider: "gemini", identity: "a", ...rows[0]! })!.windows).toEqual([]);
      const mapped = mapGatewayLimitRow({ provider: "gemini", identity: "a", ...rows[0]!, modelQuota: [{ model: MODEL, utilization: five }] })!;
      expect(mapped.windows.map((w) => w.usedPercent)).toEqual([five]);
      if (five < 80) expect(JSON.stringify(rows[0])).toContain(MODEL); // at or above the reserve nothing goes upstream, so no hold exists
    }
  });
});

describe("gemini hold wake: the held-send probe", () => {
  const HELD_KEY = `gemini\u0000b\u0000model\u0000${MODEL}`;
  /**
   * Member b holds a quota hold for the model (shared table). Request 1 picks a and waits for a's credential. Request 2 meets a 429 with a
   * Retry-After from a. Request 1 then finds its member held at send and probes b, if b may be probed. Returns both answers.
   */
  const heldSend = async (opts: { bAnswer?: () => Response; bReading?: PoolUsage; bCredential?: () => never; reserve?: number; bLoggedOut?: boolean; members?: string[]; aAnswer?: () => Response } = {}) => {
    let bReads = 0;
    let clock = T0;
    const share = new MemoryHoldShare(() => clock);
    await share.put("gemini", { key: HELD_KEY, kind: "quota", reason: "QUOTA_EXHAUSTED", family: MODEL }, 2 * DAY);
    const gate = Promise.withResolvers<void>();
    let aFirst = false;
    const creds = {
      get: async (_p: string, identity: string) => {
        if (identity === "b") { bReads++; opts.bCredential?.(); }
        if (identity === "a" && aFirst) { aFirst = false; await gate.promise; }
        return { identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, projectId: `SYNTHETIC_FIXTURE-project-${identity}` };
      },
      refreshAfter401: async () => { throw new Error("no refresh in this rig"); },
      markBlocked: async () => undefined,
      loggedOut: async (_p: string, identity: string) => identity === "b" && opts.bLoggedOut === true,
    } as unknown as GatewayDeps["creds"];
    const r = await rig((_c, who) => (who === "a" ? (opts.aAnswer ?? (() => limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("30s")])))() : (opts.bAnswer ?? (() => ok("woke b")))()), {
      members: opts.members ?? ["a", "b"], holdShare: share, creds, app: opts.reserve !== undefined ? { reservePercent: opts.reserve } : {},
    });
    if (opts.bReading) r.readings.set("b", opts.bReading);
    clock = T0 + 6 * 60_000; // past the probe interval that the imported hold set
    r.clock = clock;
    aFirst = true;
    const first = r.call(MODEL);
    await settle();
    clock += 6 * 60_000; // request 1 has imported the shared hold: its probe slot opens 5 minutes later
    r.clock = clock;
    const second = await r.call(MODEL); // a refuses with a Retry-After: a is held now
    gate.resolve();
    const advance = (ms: number) => { clock += ms; r.clock = clock; };
    return { r, first: await first, second, share, advance, bReads: () => bReads };
  };

  test("a free probe slot wakes a held member from the held-send branch, and a 200 clears its hold", async () => {
    const { r, first, share } = await heldSend();
    expect(first.status).toBe(200);
    expect(await answerBody(first)).toBe("woke b");
    expect(events(r, "quota_probe").some((e) => e.path === "send_held" && e.identity === "b")).toBe(true);
    expect(events(r, "gemini_hold_cleared")).toHaveLength(1);
    await settle();
    expect((await share.list("gemini")).filter((h) => h.key === HELD_KEY)).toHaveLength(0);
  });

  test("a probe that Google refuses again renews the hold and the client gets the quota answer", async () => {
    const { r, first } = await heldSend({ bAnswer: () => quotaFor(MODEL, { quotaResetTimeStamp: resetStamp(T0 + 2 * DAY) }) });
    expect(first.status).toBe(429);
    expect(events(r, "quota_probe").some((e) => e.path === "send_held")).toBe(true);
    expect(events(r, "gemini_hold_cleared")).toHaveLength(0);
  });

  test("a held member over the reserve is never probed by the held-send branch", async () => {
    const { r, first } = await heldSend({ bReading: underUse(95, 10, T0 + 6 * 60_000), reserve: 80 });
    expect(first.status).toBe(429);
    expect(r.who()).not.toContain("b");
    expect(events(r, "quota_probe").some((e) => e.path === "send_held")).toBe(false);
  });

  test("a credential failure of the probed member holds it and answers no-headroom, never a 502", async () => {
    // a is held by a quota refusal with a Retry-After, so only b can be probed at the later request.
    const aAnswer = () => {
      const res = quotaFor(MODEL, { quotaResetTimeStamp: resetStamp(T0 + 2 * DAY) });
      res.headers.set("retry-after", "900");
      return res;
    };
    const { r, first, advance, bReads } = await heldSend({ aAnswer, bCredential: () => { throw new GatewayCredentialError("login-dead", "gemini", "b"); } });
    expect(first.status).toBe(429);
    expect(first.headers.get("x-ais-gateway-error")).not.toBe("credential_unavailable");
    expect(r.who()).not.toContain("b");
    expect(bReads()).toBe(1);
    expect(await wire(first)).toMatchSnapshot("one member held, the probed member has a dead credential");
    // The member is held for its dead login: past the probe interval its credential is not read again.
    advance(6 * 60_000);
    expect((await r.call(MODEL)).status).toBe(429);
    await settle();
    expect(bReads()).toBe(1);
  });

  test("a logged-out held member is never probed by the held-send branch", async () => {
    const { r, first, bReads } = await heldSend({ bLoggedOut: true });
    expect(first.status).toBe(429);
    expect(bReads()).toBe(0);
    expect(r.who()).not.toContain("b");
    expect(events(r, "quota_probe").some((e) => e.path === "send_held")).toBe(false);
  });

  test("a held member that left the pool is never probed by the held-send branch", async () => {
    const { r, first, bReads } = await heldSend({ members: ["a"] });
    expect(first.status).toBe(429);
    expect(bReads()).toBe(0);
    expect(r.who()).not.toContain("b");
    expect(events(r, "quota_probe").some((e) => e.path === "send_held")).toBe(false);
  });

  test("a probe that is not allowed gives its slot back, so the next request can probe", async () => {
    const { r, first, advance } = await heldSend({ bReading: underUse(95, 10, T0 + 12 * 60_000), reserve: 80 });
    expect(first.status).toBe(429);
    expect(events(r, "quota_probe")).toHaveLength(0);
    // The reserve drops: the very next request probes without waiting for a new interval.
    advance(1000);
    r.readings.set("b", underUse(10, 10, T0 + 12 * 60_000 + 1000));
    expect(await answerBody(await r.call(MODEL))).toBe("woke b");
  });
});

describe("gemini hold wake: what a client sees", () => {
  test("a per-minute rate limit with a Retry-After of an hour holds at most a minute", async () => {
    let recovered = false;
    const r = await rig(() => (recovered ? ok("served") : limitBody(429, "RESOURCE_EXHAUSTED", [RETRY("3600s")])), { members: ["a"] });
    const first = await r.call(MODEL);
    expect(first.headers.get("retry-after")).toBe("60");
    expect(await wire(first)).toMatchSnapshot("rate limit clamped from 3600 s to 60 s");
    expect(r.state.holdsOf("a", r.clock)).toMatchObject([{ kind: "rate", until: T0 + 60_000 }]);
    recovered = true;
    r.clock = T0 + 30_000;
    expect((await r.call(MODEL)).status).toBe(429);
    expect(r.calls).toHaveLength(1);
    r.clock = T0 + 61_000;
    const woke = await r.call(MODEL);
    expect(woke.status).toBe(200);
    expect(await wire(woke)).toMatchSnapshot("200 served after the hold ends");
  });

  test("a snoozed model tells the client to come back within the probe interval, and the real reset stays in the text", async () => {
    const stampAt = T0 + 2 * DAY + 3_831_000;
    const r = await rig((c) => (modelOf(c) === MODEL ? quotaFor(MODEL, { quotaResetTimeStamp: resetStamp(stampAt) }, [RETRY("172800s")]) : ok("x")), { members: ["a"] });
    const refusals = [await r.call(MODEL)];
    await settle();
    r.clock = T0 + 60_000;
    refusals.push(await r.call(MODEL)); // the gateway's own answer while the model is held
    for (const res of refusals) {
      expect(res.status).toBe(429);
      expect(res.headers.get("retry-after")).toBe("300");
      const text = JSON.stringify(await res.json());
      expect(text).toContain(resetStamp(stampAt));
      expect(text).not.toContain("172800");
    }
    expect(r.state.holdsOf("a", r.clock)).toMatchObject([{ kind: "quota", until: stampAt }]);
  });

  test("the 429 a client gets while its model is snoozed (the no-headroom symptom)", async () => {
    const r = await rig((c) => (modelOf(c) === MODEL ? quotaFor(MODEL, { quotaResetTimeStamp: resetStamp(T0 + 2 * DAY + 3_831_000) }) : ok("x")), { members: ["a", "b"] });
    r.readings.set("a", underUse(0, 0));
    r.readings.set("b", underUse(0, 0));
    await r.call(MODEL);
    await r.call(MODEL);
    await settle();
    r.clock = T0 + 60_000;
    const snoozed = await r.call(MODEL);
    expect(snoozed.status).toBe(429);
    expect(await wire(snoozed)).toMatchSnapshot();
  });

  test("a pool with one dead and one held member answers a quota 429 with the held member's reset", async () => {
    const creds = {
      get: async (_p: string, identity: string) => {
        if (identity === "a") throw new GatewayCredentialError("login-dead", "gemini", "a");
        return { identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, projectId: `SYNTHETIC_FIXTURE-project-${identity}` };
      },
      refreshAfter401: async () => { throw new Error("no refresh in this rig"); },
      markBlocked: async () => undefined,
      loggedOut: async (_p: string, identity: string) => identity === "a",
    } as unknown as GatewayDeps["creds"];
    const r = await rig(() => quotaFor(MODEL, { quotaResetTimeStamp: resetStamp(T0 + 2 * DAY) }), { members: ["a", "b"], creds });
    expect((await r.call(MODEL)).status).toBe(429);
    await settle();
    const second = await r.call(MODEL);
    expect(second.status).toBe(429);
    expect(await wire(second)).toMatchSnapshot();
  });
});
