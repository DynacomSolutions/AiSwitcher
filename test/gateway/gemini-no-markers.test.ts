import { describe, expect, test } from "bun:test";
import { GatewayCredentialError } from "../../src/gateway/credentials.ts";
import type { GatewayDeps } from "../../src/gateway/app.ts";
import type { PoolUsage } from "../../src/identities/pool/adapter.ts";
import { limitTextAtEnd } from "../../src/acp/relay.ts";
import { isLimitFailure, resetFromText } from "../../src/acp/limit-snooze.ts";
import { RESET_SETTLE_BUFFER_SEC } from "../../src/gateway/native-limit.ts";
import { formatLimitTimes } from "../../src/shared/limit-times.ts";
import { INFO, RETRY, T0, answerBody, errBody, limitBody, ok, rig, type Call, type Rig } from "./helpers/gemini-rig.ts";

/**
 * Owner rules (Thomas, 7 Dec 2026). The reserve is real and uses a fresh reading of the window of the requested model. A stored,
 * synced or restored hold marker never refuses a request: Google is asked fresh. A missing, stale or failed reading never refuses.
 * When the gateway refuses for its own reserve, the answer is the native Google quota refusal built from the real window resets.
 * When Google really refuses, its answer passes through unchanged. Fake Google, fake usage source, memory store, fake clock.
 */

const NEON = "gemini-4-neon-medium";
const FLASH = "gemini-2.5-flash-lite";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const modelOf = (c: Call): string => ((JSON.parse(c.body) as { model: string }).model).replace(/^models\//, "");
const stamp = (ms: number) => new Date(ms).toISOString();
const noMillis = (ms: number) => stamp(ms).replace(/\.\d{3}Z$/, "Z");
const events = (r: Rig, event: string) => r.logs.filter((l) => l.event === event);
/** The account-level windows (the Gemini web 5-hour and weekly windows, from `retrieveUserQuotaSummary`): the only figures the reserve reads. */
const acct = (five: number, week: number, fiveReset: number, weekReset: number) => [
  { label: "five-hour", utilization: five, resetsAt: stamp(fiveReset), model: "Gemini" },
  { label: "seven-day", utilization: week, resetsAt: stamp(weekReset), model: "Gemini" },
];
/** Per-model figures that some accounts show: present, but never a reason to refuse (this account has no per-model quota). */
const perModel = (utilization: number) => [{ label: "per-model", model: NEON, utilization, resetsAt: stamp(T0 + 3 * DAY) }];
const reading = (windows: NonNullable<PoolUsage["windows"]>, at = T0, extra: Partial<PoolUsage> = {}): PoolUsage => ({ status: "live", capturedAt: stamp(at), windows, ...extra });
const low = (at = T0) => reading(acct(10, 20, at + 5 * HOUR, at + 7 * DAY), at);
const fullAccount = (fiveReset: number, at = T0) => reading(acct(100, 40, fiveReset, T0 + 5 * DAY), at);
const quotaBody = (model: string, resetAt: number) => errBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { model, quotaResetTimeStamp: stamp(resetAt) }), RETRY("259200s")], "You have exhausted your capacity on this model.");
const quota = (model: string, resetAt: number) => new Response(quotaBody(model, resetAt), { status: 429, headers: { "content-type": "application/json", "retry-after": "259200" } });
/**
 * A marker store that holds every kind of hold for both members (account, family and per-model keys) with a reset 3 days away. The gateway
 * no longer has a hold store; this one is handed to it as a dependency that an old build used, and any read of it fails the test.
 */
const reads: string[] = [];
const seedStore = (): Record<string, unknown> => {
  const rows = ["a", "b"].flatMap((m) => [`gemini\u0000${m}\u0000model\u0000${NEON}`, `gemini\u0000${m}\u0000model\u0000Gemini`, `gemini\u0000${m}`].map((key) => ({ key, kind: "quota", reason: "QUOTA_EXHAUSTED", remainingMs: 3 * DAY })));
  return { holdShare: { list: async () => { reads.push("list"); return rows; }, put: async () => { reads.push("put"); }, remove: async () => { reads.push("remove"); } } };
};

/**
 * How the Antigravity client and the Google SDKs read a 429: the RetryInfo delay, else the retry-after header, and the quota reset stamp of
 * the ErrorInfo. A client that finds no reset time retries a bare 429 for minutes, so a refusal without one is a contract failure.
 */
const clientReads = async (res: Response) => {
  const body = (await res.clone().json()) as { error: { code: number; status: string; message: string; details?: Array<Record<string, unknown>> } };
  const details = body.error.details ?? [];
  const info = details.find((d) => d["@type"] === "type.googleapis.com/google.rpc.ErrorInfo") as { reason: string; metadata?: Record<string, string> } | undefined;
  const retry = details.find((d) => d["@type"] === "type.googleapis.com/google.rpc.RetryInfo") as { retryDelay: string } | undefined;
  const headerSec = Number(res.headers.get("retry-after"));
  const delaySec = retry ? Number(/^(\d+(?:\.\d+)?)s$/.exec(retry.retryDelay)?.[1]) : Number.NaN;
  return { http: res.status, status: body.error.status, reason: info?.reason, model: info?.metadata?.model, resetStamp: info?.metadata?.quotaResetTimeStamp, delaySec, headerSec, message: body.error.message };
};

describe("gemini: a stored marker never refuses, Google is asked fresh", () => {
  test("a restored per-model hold with a reset 3 days away is ignored and the request reaches Google", async () => {
    const r = await rig(() => ok("served"), { extraDeps: seedStore() });
    r.readings.set("a", low());
    r.readings.set("b", low());
    const res = await r.call(NEON);
    expect(res.status).toBe(200);
    expect(await answerBody(res)).toBe("served");
    expect(r.calls).toHaveLength(1);
    expect(events(r, "quota_probe")).toHaveLength(0);
    expect(reads).toEqual([]); // the store is never read or written
    expect(await answerBody(await r.call(FLASH))).toBe("served");
    expect(r.calls).toHaveLength(2);
  });

  test("a real refusal of neon-medium on every member leaves no state: the next request asks Google again and flash-lite is served", async () => {
    const r = await rig((c) => (modelOf(c) === NEON ? quota(NEON, T0 + 3 * DAY) : ok("flash")), { members: ["a"] });
    r.readings.set("a", low());
    expect((await r.call(NEON)).status).toBe(429);
    expect(await answerBody(await r.call(FLASH))).toBe("flash");
    expect((await r.call(NEON)).status).toBe(429);
    expect(r.calls.map(modelOf)).toEqual([NEON, FLASH, NEON]);
    expect(events(r, "quota_probe")).toHaveLength(0);
  });
});

describe("gemini: the reserve decides on a fresh reading at request time", () => {
  test("the old reading said full, the fresh reading shows headroom: the request is served", async () => {
    const r = await rig(() => ok("served"), { readingFor: () => low() });
    r.readings.set("a", fullAccount(T0 + DAY));
    r.readings.set("b", fullAccount(T0 + DAY));
    expect(await answerBody(await r.call(NEON))).toBe("served");
    expect(r.refreshed.length).toBeGreaterThan(0);
  });

  test("the usage source gives nothing: the request goes to Google and the degraded state is logged", async () => {
    const r = await rig(() => ok("served"));
    expect(await answerBody(await r.call(NEON))).toBe("served");
    expect(r.calls).toHaveLength(1);
    expect(events(r, "gemini_usage_degraded").length).toBeGreaterThan(0);
  });

  test("a stale or failed reading never refuses", async () => {
    const r = await rig(() => ok("served"), { readingFor: () => ({ ...fullAccount(T0 + DAY), stale: true }) });
    expect(await answerBody(await r.call(NEON))).toBe("served");
    const failed = await rig(() => ok("served"), { readingFor: () => ({ status: "unavailable", windows: [], error: "boom", capturedAt: stamp(T0) }) });
    expect(await answerBody(await failed.call(NEON))).toBe("served");
  });

  test("a reading that is full with no reset time on its windows is no refusal: Google is asked", async () => {
    const r = await rig(() => ok("served"), { readingFor: () => ({ ...low(), windows: [{ label: "five-hour", utilization: 100, model: "Gemini" }] }) });
    expect(await answerBody(await r.call(NEON))).toBe("served");
  });

  test("the reserve refusal is the native Google quota answer with the earliest reset of the mixed pool", async () => {
    // a is full until its 5-hour window resets (2 h, the weekly is below the reserve); b is full until its weekly window resets (1 day).
    const r = await rig(() => ok("must not be sent"), {
      readingFor: (who) => (who === "a" ? reading(acct(100, 40, T0 + 2 * HOUR, T0 + 5 * DAY)) : fullAccount(T0 + DAY)),
    });
    const buffered = T0 + 2 * HOUR + RESET_SETTLE_BUFFER_SEC * 1000;
    const delaySec = 7200 + RESET_SETTLE_BUFFER_SEC;
    const res = await r.call(NEON);
    expect(r.calls).toHaveLength(0);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe(String(delaySec));
    const text = await res.text();
    expect(text).not.toContain("no-headroom");
    expect(JSON.parse(text)).toEqual({
      error: {
        code: 429,
        message: `You've hit your rate limit (AIS gateway reserve for ${NEON}; resets ${formatLimitTimes(buffered)}). Resets in ${delaySec}s. Resets at ${noMillis(buffered)}.`,
        status: "RESOURCE_EXHAUSTED",
        details: [
          { "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "QUOTA_EXHAUSTED", domain: "cloudcode-pa.googleapis.com", metadata: { model: NEON, quotaResetDelay: `${delaySec}s`, quotaResetTimeStamp: noMillis(buffered) } },
          { "@type": "type.googleapis.com/google.rpc.RetryInfo", retryDelay: `${delaySec}s` },
        ],
      },
    });
  });

  test("contract: the client snoozes until the real reset and the request is served after it", async () => {
    const reset = T0 + 90 * 60_000;
    const buffered = reset + RESET_SETTLE_BUFFER_SEC * 1000;
    let after = false;
    const r = await rig(() => ok("woke"), { readingFor: () => (after ? low(r_clock()) : reading(acct(100, 40, reset, reset + 5 * DAY), r_clock())) });
    const r_clock = () => r.clock;
    const res = await r.call(NEON);
    const read = await clientReads(res);
    expect(read).toMatchObject({ http: 429, status: "RESOURCE_EXHAUSTED", reason: "QUOTA_EXHAUSTED", model: NEON });
    // The three signals the client reads name the same instant: the stamp, the RetryInfo delay and the retry-after header.
    const snoozeUntil = Date.parse(read.resetStamp!);
    expect(snoozeUntil).toBe(buffered);
    expect(read.delaySec).toBe(90 * 60 + RESET_SETTLE_BUFFER_SEC);
    expect(read.headerSec).toBe(90 * 60 + RESET_SETTLE_BUFFER_SEC);
    expect(T0 + read.delaySec * 1000).toBe(snoozeUntil);
    // Waking: still refused one second before the reset, served after it.
    r.clock = reset - 1_000;
    expect((await r.call(NEON)).status).toBe(429);
    r.clock = reset + 1_000;
    after = true;
    expect(await answerBody(await r.call(NEON))).toBe("woke");
    expect(r.calls).toHaveLength(1);
  });

  test("relay contract: the message is a limit sentence the ACP relay reads, and the snooze goes to the real reset", async () => {
    const reset = T0 + 3 * HOUR;
    const buffered = reset + RESET_SETTLE_BUFFER_SEC * 1000;
    const r = await rig(() => ok("x"), { readingFor: () => reading(acct(100, 40, reset, reset + 5 * DAY)) });
    const body = (await (await r.call(NEON)).json()) as { error: { message: string } };
    // agy shows the message as the last line of the turn; the relay turns it into a usage-limit failure and snoozes until the reset.
    const turnText = `thinking...\n\u26a0 ${body.error.message}`;
    const sentence = limitTextAtEnd(turnText);
    expect(sentence).toBe(body.error.message);
    expect(isLimitFailure({ text: sentence! })).toBe(true);
    expect(resetFromText(sentence!, T0)?.getTime()).toBe(buffered);
  });

});

describe("gemini: the reserve reads the account-level window only", () => {
  test("per-model data at 100% but the account has headroom: the request is served (Thomas's case)", async () => {
    const r = await rig(() => ok("served"), { readingFor: () => reading([...acct(10, 20, T0 + 5 * HOUR, T0 + 7 * DAY), ...perModel(100)]) });
    expect(await answerBody(await r.call(NEON))).toBe("served");
    expect(r.calls).toHaveLength(1);
  });
  test("no per-model data at all: served", async () => {
    const r = await rig(() => ok("served"), { readingFor: () => low() });
    expect(await answerBody(await r.call(NEON))).toBe("served");
  });
  test("the account window fresh at 100%: refused natively with that window's real reset, per-model data is not read", async () => {
    const r = await rig(() => ok("must not be sent"), { readingFor: () => reading([...acct(100, 40, T0 + 4 * HOUR, T0 + 5 * DAY), ...perModel(0)]) });
    const res = await r.call(NEON);
    expect(r.calls).toHaveLength(0);
    expect(await clientReads(res)).toMatchObject({ http: 429, status: "RESOURCE_EXHAUSTED", reason: "QUOTA_EXHAUSTED", model: NEON, resetStamp: noMillis(T0 + 4 * HOUR + RESET_SETTLE_BUFFER_SEC * 1000), headerSec: 4 * 3600 + RESET_SETTLE_BUFFER_SEC });
  });
  test("a refresh that hangs is not rescued by a cached full reading: the request goes to Google and the degraded state is logged", async () => {
    const r = await rig(() => ok("served"), { readingFor: () => new Promise<never>(() => {}) });
    r.readings.set("a", fullAccount(T0 + 4 * HOUR, T0 - 10_000));
    r.readings.set("b", fullAccount(T0 + 4 * HOUR, T0 - 10_000));
    expect(await answerBody(await r.call(NEON))).toBe("served");
    expect(r.calls).toHaveLength(1);
    expect(events(r, "gemini_usage_degraded").some((e) => e.reason === "timeout")).toBe(true);
  }, 15_000);
  test("the usage source is unavailable: the request is served", async () => {
    const r = await rig(() => ok("served"), { readingFor: () => ({ status: "unavailable", windows: [], error: "down", capturedAt: stamp(T0) }) });
    expect(await answerBody(await r.call(NEON))).toBe("served");
  });
});

describe("gemini: Google's own answer passes through", () => {
  test("a real per-model QUOTA_EXHAUSTED on every member returns Google's first refusal byte for byte", async () => {
    const reset = T0 + 3 * DAY;
    const r = await rig(() => quota(NEON, reset));
    r.readings.set("a", low());
    r.readings.set("b", low());
    const res = await r.call(NEON);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("259200");
    expect(await res.text()).toBe(quotaBody(NEON, reset));
    expect(r.calls).toHaveLength(2); // both members asked in this request
    const refusals = events(r, "gemini_refusal");
    expect(refusals.map((l) => l.member).sort()).toEqual(["a", "b"]);
    expect(refusals[0]).toMatchObject({ app: "gem", model: NEON, http: 429, reset: stamp(reset) });
    expect((await r.call(NEON)).status).toBe(429);
    expect(r.calls).toHaveLength(4); // asked again: nothing carried over
  });

  test("a real per-minute RESOURCE_EXHAUSTED with a retryDelay passes through with Google's own delay", async () => {
    const body = errBody(429, "RESOURCE_EXHAUSTED", [RETRY("20s")], "Resource has been exhausted (e.g. check quota).");
    const r = await rig(() => new Response(body, { status: 429, headers: { "content-type": "application/json", "retry-after": "20" } }), { members: ["a"] });
    r.readings.set("a", low());
    const res = await r.call(NEON);
    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("20");
    expect(await res.text()).toBe(body);
  });

  test("a real 429 on the first member then 200 on the next serves from the next member", async () => {
    let n = 0;
    const r = await rig(() => (n++ === 0 ? quota(NEON, T0 + DAY) : ok("from the second")));
    r.readings.set("a", low());
    r.readings.set("b", low());
    const res = await r.call(NEON);
    expect(res.status).toBe(200);
    expect(await answerBody(res)).toBe("from the second");
    expect(r.calls).toHaveLength(2);
    expect(new Set(r.who()).size).toBe(2);
  });

  test("a 503 model capacity answer is Google's own and never a stored backoff", async () => {
    const capacity = () => limitBody(503, "UNAVAILABLE", [INFO("MODEL_CAPACITY_EXHAUSTED", { model: NEON }), RETRY("120s")]);
    const r = await rig((c) => (modelOf(c) === NEON ? capacity() : ok("flash")), { members: ["a"] });
    r.readings.set("a", low());
    const res = await r.call(NEON);
    expect(res.status).toBe(503);
    expect(await res.text()).toBe(errBody(503, "UNAVAILABLE", [INFO("MODEL_CAPACITY_EXHAUSTED", { model: NEON }), RETRY("120s")]));
    const before = r.calls.length;
    expect((await r.call(NEON)).status).toBe(503);
    expect(r.calls.length).toBeGreaterThan(before);
  });
});

describe("gemini: no member can serve for a reason that is not a limit", () => {
  const dead = {
    get: async (_p: string, identity: string) => { throw new GatewayCredentialError("login-dead", "gemini", identity); },
    refreshAfter401: async () => { throw new Error("no refresh in this rig"); },
    markBlocked: async () => undefined,
    loggedOut: async () => false,
  } as unknown as GatewayDeps["creds"];

  test("every account expired gives the native 401 UNAUTHENTICATED credential error, never a limit error", async () => {
    const r = await rig(() => ok("must not be sent"), { creds: dead, extraDeps: seedStore() });
    const res = await r.call(NEON);
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: number; status: string; message: string } };
    expect(body.error).toMatchObject({ code: 401, status: "UNAUTHENTICATED" });
    expect(body.error.message).not.toContain("hit your");
    expect(body.error.message).not.toContain("no-headroom");
    expect(r.calls).toHaveLength(0);
    expect((await r.call(NEON)).status).toBe(401); // asked again: no marker
  });

  test("a pool with no identity answers a native 503 UNAVAILABLE, not a limit error", async () => {
    const r = await rig(() => ok("must not be sent"), { members: [] });
    const res = await r.call(NEON);
    expect(res.status).toBe(503);
    expect(await res.json()).toMatchObject({ error: { code: 503, status: "UNAVAILABLE" } });
  });
});
