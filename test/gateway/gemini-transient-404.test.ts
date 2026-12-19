import { describe, expect, test } from "bun:test";
import { REPLAY_LIMIT_BYTES } from "../../src/gateway/app.ts";
import { GatewayCredentialError } from "../../src/gateway/credentials.ts";
import { GeminiState } from "../../src/gateway/gemini-state.ts";
import { isGeminiNotFoundError } from "../../src/gateway/gemini-wire.ts";
import { ANTIGRAVITY_CLIENT_USER_AGENT } from "../../src/identities/gemini-oauth.ts";
import { answerBody, envelope, errBody, INFO, limitBody, ok, projectOf, RETRY, rig, T0 } from "./helpers/gemini-rig.ts";

const enc = new TextEncoder();
const LIVE_MODEL = "gemini-4-neon-medium";
const UNKNOWN_MODEL = "gemini-unknown-model-99";
const NOT_FOUND_OBJECT = JSON.stringify({ error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } });
const NOT_FOUND_ARRAY = JSON.stringify([{ error: { code: 404, message: "Requested entity was not found.", status: "NOT_FOUND" } }]);
const notFound = (body = NOT_FOUND_OBJECT): Response => new Response(body, { status: 404, headers: { "content-type": "application/json" } });

function seededState(app: string, models: string[]): GeminiState {
  const state = new GeminiState();
  state.noteLiveModels(app, new Set(models), T0);
  return state;
}

describe("gateway: transient Gemini 404 NOT_FOUND retry and logging", () => {
  test("isGeminiNotFoundError detects object-wrapped and array-wrapped Google NOT_FOUND bodies", () => {
    expect(isGeminiNotFoundError(enc.encode(NOT_FOUND_OBJECT))).toBe(true);
    expect(isGeminiNotFoundError(enc.encode(NOT_FOUND_ARRAY))).toBe(true);
    expect(isGeminiNotFoundError(enc.encode(JSON.stringify({ error: { code: 404, message: "Requested entity was not found." } })))).toBe(true);
    expect(isGeminiNotFoundError(enc.encode(JSON.stringify({ error: { code: 400, message: "Bad request", status: "INVALID_ARGUMENT" } })))).toBe(false);
    expect(isGeminiNotFoundError(enc.encode("{}"))).toBe(false);
    expect(isGeminiNotFoundError(new Uint8Array(0))).toBe(false);
  });

  test("known live model in a pool fails over once to another eligible member without holding the first member", async () => {
    const waits: number[] = [];
    let aCalls = 0;
    const state = seededState("gem", [LIVE_MODEL]);
    const r = await rig(
      (_c, who) => {
        if (who === "a" && aCalls++ === 0) return notFound(NOT_FOUND_ARRAY);
        return ok(`from ${who}`);
      },
      {
        members: ["a", "b"],
        sleep: async (_r, ms) => { waits.push(ms); },
        extraDeps: { geminiState: state },
      },
    );

    const first = await r.call(LIVE_MODEL);
    expect(first.status).toBe(200);
    expect(await answerBody(first)).toBe("from b");
    expect(r.who()).toEqual(["a", "b"]);
    expect(waits).toEqual([]);
    expect(r.blocked).toEqual([]);

    const retryLog = r.logs.find((l) => l.event === "gemini_transient_404_retry");
    expect(retryLog).toMatchObject({ event: "gemini_transient_404_retry", app: "gem", from: "a", to: "b", model: LIVE_MODEL, http: 404 });
    expect(retryLog?.delayMs).toBeUndefined();

    // Status-only refused attempt on member a (0 tokens) plus served row on member b.
    const rows = await r.rows();
    expect(rows.map((row) => [row.identity, row.status, row.httpStatus, row.inputTokens, row.outputTokens])).toEqual([
      ["a", "upstream_error", 404, 0, 0],
      ["b", "ok", 200, 0, 0],
    ]);

    // Member a is not held or blocked: the next request picks a first again and succeeds.
    r.calls.length = 0;
    const second = await r.call(LIVE_MODEL);
    expect(second.status).toBe(200);
    expect(await answerBody(second)).toBe("from a");
    expect(r.who()).toEqual(["a"]);
  });

  test("known live model on a pinned app retries the same member once after a brief abortable sleep", async () => {
    const waits: number[] = [];
    let calls = 0;
    const state = seededState("gem", [LIVE_MODEL]);
    const r = await rig(
      () => (calls++ === 0 ? notFound(NOT_FOUND_OBJECT) : ok("recovered")),
      {
        members: ["a"],
        app: { target: { kind: "pin", identity: "a" } },
        sleep: async (_r, ms) => { waits.push(ms); },
        extraDeps: { geminiState: state },
      },
    );

    const res = await r.call(LIVE_MODEL);
    expect(res.status).toBe(200);
    expect(await answerBody(res)).toBe("recovered");
    expect(r.who()).toEqual(["a", "a"]);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(300);
    expect(waits[0]).toBeLessThanOrEqual(500);
    expect(r.blocked).toEqual([]);
    expect(r.logs.find((l) => l.event === "gemini_transient_404_retry")).toMatchObject({
      event: "gemini_transient_404_retry",
      from: "a",
      to: "a",
      model: LIVE_MODEL,
      http: 404,
      delayMs: waits[0],
    });
  });

  test("known live model in a single-member pool retries the same member after a brief sleep", async () => {
    const waits: number[] = [];
    let calls = 0;
    const state = seededState("gem", [LIVE_MODEL]);
    const r = await rig(
      () => (calls++ === 0 ? notFound(NOT_FOUND_OBJECT) : ok("single ok")),
      {
        members: ["a"],
        sleep: async (_r, ms) => { waits.push(ms); },
        extraDeps: { geminiState: state },
      },
    );

    const res = await r.call(LIVE_MODEL);
    expect(res.status).toBe(200);
    expect(await answerBody(res)).toBe("single ok");
    expect(r.who()).toEqual(["a", "a"]);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(300);
    expect(waits[0]).toBeLessThanOrEqual(500);
  });

  test("unknown or unlisted Gemini model does not retry and logs redacted upstream.message", async () => {
    const waits: number[] = [];
    const state = seededState("gem", [LIVE_MODEL]);
    const link = "https://accounts.google.com/signin/continue?plt=SYNTHETIC_FIXTURE-plt";
    const body = JSON.stringify([
      {
        error: {
          code: 404,
          message: `Requested entity was not found for project ${projectOf("a")} at ${link} with Bearer SYNTHETIC_FIXTURE.secret`,
          status: "NOT_FOUND",
        },
      },
    ]);
    const r = await rig(
      () => notFound(body),
      {
        members: ["a", "b"],
        sleep: async (_r, ms) => { waits.push(ms); },
        extraDeps: { geminiState: state },
      },
    );

    const res = await r.call(UNKNOWN_MODEL);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(body);
    expect(r.who()).toEqual(["a"]);
    expect(waits).toEqual([]);
    expect(r.logs.some((l) => l.event === "gemini_transient_404_retry")).toBe(false);

    const reqLog = r.logs.find((l) => l.event === "request")!;
    expect(reqLog).toMatchObject({
      http: 404,
      google: { status: "NOT_FOUND" },
      upstream: {
        code: "404",
        message: "Requested entity was not found for project <project> at <link> with Bearer [redacted]",
      },
    });
    const allLogs = JSON.stringify(r.logs);
    expect(allLogs).not.toContain(projectOf("a"));
    expect(allLogs).not.toContain("SYNTHETIC_FIXTURE");
    expect(allLogs).not.toContain("accounts.google.com");
  });

  test("3-member pool: members a and b answer 404 and c answers 200, so the client gets 200", async () => {
    const state = seededState("gem", [LIVE_MODEL]);
    const r = await rig(
      (_c, who) => (who === "c" ? ok("from c") : notFound(NOT_FOUND_OBJECT)),
      { members: ["a", "b", "c"], extraDeps: { geminiState: state } },
    );

    const res = await r.call(LIVE_MODEL);
    expect(res.status).toBe(200);
    expect(await answerBody(res)).toBe("from c");
    expect(r.who()).toEqual(["a", "b", "c"]);
    const hops = r.logs.filter((l) => l.event === "gemini_transient_404_retry");
    expect(hops.map((l) => [l.from, l.to, l.model])).toEqual([["a", "b", LIVE_MODEL], ["b", "c", LIVE_MODEL]]);
    expect(r.logs.some((l) => l.event === "gemini_404_all_members")).toBe(false);
  });

  test("pool where every member answers 404: each member is tried once and the last 404 returns unchanged", async () => {
    const state = seededState("gem", [LIVE_MODEL]);
    const r = await rig(
      () => notFound(NOT_FOUND_OBJECT),
      {
        members: ["a", "b", "c"],
        sleep: async () => undefined,
        extraDeps: { geminiState: state },
      },
    );

    const res = await r.call(LIVE_MODEL);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(NOT_FOUND_OBJECT);
    expect(r.who()).toEqual(["a", "b", "c"]);
    expect(r.logs.filter((l) => l.event === "gemini_transient_404_retry")).toHaveLength(2);
    expect(r.logs.find((l) => l.event === "gemini_404_all_members")).toMatchObject({
      event: "gemini_404_all_members",
      app: "gem",
      model: LIVE_MODEL,
      tried: ["a", "b", "c"],
    });
    const reqLog = r.logs.find((l) => l.event === "request")!;
    expect(reqLog).toMatchObject({
      http: 404,
      google: { status: "NOT_FOUND" },
      upstream: { code: "404", message: "Requested entity was not found." },
    });
  });

  test("non-replayable (streamed) request over REPLAY_LIMIT_BYTES does not retry on 404", async () => {
    const state = seededState("gem", [LIVE_MODEL]);
    const upstreamWho: string[] = [];
    const r = await rig(
      () => notFound(NOT_FOUND_OBJECT),
      {
        members: ["a", "b"],
        extraDeps: {
          geminiState: state,
          fetch: (async (_input: string | URL | Request, init?: RequestInit) => {
            const auth = new Headers(init?.headers).get("authorization") ?? "";
            upstreamWho.push(/tok-(\w+)-/.exec(auth)?.[1] ?? "?");
            if (init?.body instanceof ReadableStream) {
              await init.body.cancel();
            }
            return notFound(NOT_FOUND_OBJECT);
          }) as typeof fetch,
        },
      },
    );
    const pad = "x".repeat(REPLAY_LIMIT_BYTES + 1024);
    const payload = enc.encode(
      `{"project":"SYNTHETIC_FIXTURE-p","model":"models/${LIVE_MODEL}","request":{"contents":[{"role":"user","parts":[{"text":"${pad}"}]}]}}`,
    );
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    });
    const res = await r.gw.request("http://gw.test/gem/v1internal:generateContent", {
      method: "POST",
      body: stream,
      headers: {
        authorization: `Bearer ${r.token}`,
        "content-type": "application/json",
        "user-agent": ANTIGRAVITY_CLIENT_USER_AGENT,
      },
    });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(NOT_FOUND_OBJECT);
    expect(upstreamWho).toEqual(["a"]);
    expect(r.logs.some((l) => l.event === "gemini_transient_404_retry")).toBe(false);
  });

  test("non-model calls such as countTokens do not retry on 404", async () => {
    const state = seededState("gem", [LIVE_MODEL]);
    const r = await rig(
      () => notFound(NOT_FOUND_OBJECT),
      {
        members: ["a", "b"],
        extraDeps: { geminiState: state },
      },
    );

    const res = await r.gw.request("http://gw.test/gem/v1internal:countTokens", {
      method: "POST",
      body: envelope(LIVE_MODEL, '{"contents":[{"role":"user","parts":[{"text":"hi"}]}]}'),
      headers: {
        authorization: `Bearer ${r.token}`,
        "content-type": "application/json",
        "user-agent": ANTIGRAVITY_CLIENT_USER_AGENT,
      },
    });
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(NOT_FOUND_OBJECT);
    expect(r.who()).toEqual(["a"]);
    expect(r.logs.some((l) => l.event === "gemini_transient_404_retry")).toBe(false);
  });

  test("3-member pool after 404 -> 429 fails over to c without re-picking a (and leaves no cross-request hold on a)", async () => {
    const state = seededState("gem", [LIVE_MODEL]);
    let aCalls = 0;
    const r = await rig(
      (_c, who) => {
        if (who === "a" && aCalls++ === 0) return notFound(NOT_FOUND_OBJECT);
        if (who === "b") return limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { model: LIVE_MODEL, quotaResetDelay: "1h" })]);
        return ok(`from ${who}`);
      },
      { members: ["a", "b", "c"], extraDeps: { geminiState: state } },
    );

    const res = await r.call(LIVE_MODEL);
    expect(res.status).toBe(200);
    expect(await answerBody(res)).toBe("from c");
    expect(r.who()).toEqual(["a", "b", "c"]);

    // Member a still has no cross-request hold on the next request.
    r.calls.length = 0;
    const next = await r.call(LIVE_MODEL);
    expect(next.status).toBe(200);
    expect(await answerBody(next)).toBe("from a");
    expect(r.who()).toEqual(["a"]);
  });

  test("3-member pool after 404 -> 403 suspension fails over to c without re-picking a", async () => {
    const state = seededState("gem", [LIVE_MODEL]);
    const r = await rig(
      (_c, who) => {
        if (who === "a") return notFound(NOT_FOUND_OBJECT);
        if (who === "b") return limitBody(403, "PERMISSION_DENIED", [INFO("TOS_VIOLATION")]);
        return ok(`from ${who}`);
      },
      { members: ["a", "b", "c"], extraDeps: { geminiState: state } },
    );

    const res = await r.call(LIVE_MODEL);
    expect(res.status).toBe(200);
    expect(await answerBody(res)).toBe("from c");
    expect(r.who()).toEqual(["a", "b", "c"]);
  });

  test("3-member pool after 404 -> short 503 capacity retry excludes both a and b and picks c", async () => {
    const waits: number[] = [];
    const state = seededState("gem", [LIVE_MODEL]);
    const r = await rig(
      (_c, who) => {
        if (who === "a") return notFound(NOT_FOUND_OBJECT);
        if (who === "b") return limitBody(503, "UNAVAILABLE", [INFO("MODEL_CAPACITY_EXHAUSTED", { model: LIVE_MODEL }), RETRY("5s")]);
        return ok(`from ${who}`);
      },
      {
        members: ["a", "b", "c"],
        sleep: async (_r, ms) => { waits.push(ms); },
        extraDeps: { geminiState: state },
      },
    );

    const res = await r.call(LIVE_MODEL);
    expect(res.status).toBe(200);
    expect(await answerBody(res)).toBe("from c");
    expect(r.who()).toEqual(["a", "b", "c"]);
    expect(waits).toEqual([5_000]);
  });

  test("3-member pool after 404 -> long 503 capacity failover picks c without re-picking a", async () => {
    const state = seededState("gem", [LIVE_MODEL]);
    const r = await rig(
      (_c, who) => {
        if (who === "a") return notFound(NOT_FOUND_OBJECT);
        if (who === "b") return limitBody(503, "UNAVAILABLE", [INFO("MODEL_CAPACITY_EXHAUSTED", { model: LIVE_MODEL }), RETRY("120s")]);
        return ok(`from ${who}`);
      },
      { members: ["a", "b", "c"], extraDeps: { geminiState: state } },
    );

    const res = await r.call(LIVE_MODEL);
    expect(res.status).toBe(200);
    expect(await answerBody(res)).toBe("from c");
    expect(r.who()).toEqual(["a", "b", "c"]);
  });

  test("404 retry hitting a credential failure on b returns a's 404 with a single ledger row and scrubs a's project ID", async () => {
    const state = seededState("gem", [LIVE_MODEL]);
    const body = JSON.stringify({
      error: {
        code: 404,
        message: `Requested entity was not found for ${projectOf("a")}`,
        status: "NOT_FOUND",
      },
    });
    const blocked: string[] = [];
    const r = await rig(
      () => notFound(body),
      {
        members: ["a", "b"],
        creds: {
          get: async (_p: string, identity: string) => {
            if (identity === "b") throw new GatewayCredentialError("login-dead", "gemini", "b");
            return { identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, projectId: projectOf(identity) };
          },
          refreshAfter401: async () => { throw new Error("no refresh in this rig"); },
          markBlocked: async (_p: string, identity: string) => { blocked.push(identity); },
          loggedOut: async (_p: string, identity: string) => blocked.includes(identity),
        } as unknown as Parameters<typeof rig>[1] extends { creds?: infer C } ? C : never,
        extraDeps: { geminiState: state },
      },
    );

    const res = await r.call(LIVE_MODEL);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(body);

    const rows = await r.rows();
    expect(rows.map((row) => [row.identity, row.status, row.httpStatus])).toEqual([
      ["a", "upstream_error", 404],
    ]);

    const reqLog = r.logs.find((l) => l.event === "request")!;
    expect(reqLog).toMatchObject({
      http: 404,
      upstream: { code: "404", message: "Requested entity was not found for <project>" },
    });
    expect(JSON.stringify(r.logs)).not.toContain(projectOf("a"));
  });

  test("delayMs > 0 retry hitting a credential failure falls back to the original 404 cleanly", async () => {
    const state = seededState("gem", [LIVE_MODEL]);
    let getCalls = 0;
    const r = await rig(
      () => notFound(NOT_FOUND_OBJECT),
      {
        members: ["a"],
        app: { target: { kind: "pin", identity: "a" } },
        creds: {
          get: async (_p: string, identity: string) => {
            if (getCalls++ > 0) throw new GatewayCredentialError("login-dead", "gemini", identity);
            return { identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, projectId: projectOf(identity) };
          },
          refreshAfter401: async () => { throw new Error("no refresh in this rig"); },
          markBlocked: async () => undefined,
          loggedOut: async () => false,
        } as unknown as Parameters<typeof rig>[1] extends { creds?: infer C } ? C : never,
        extraDeps: { geminiState: state },
      },
    );

    const res = await r.call(LIVE_MODEL);
    expect(res.status).toBe(404);
    expect(await res.text()).toBe(NOT_FOUND_OBJECT);
    const rows = await r.rows();
    expect(rows.map((row) => [row.identity, row.status, row.httpStatus])).toEqual([
      ["a", "upstream_error", 404],
    ]);
  });

  test("failover-loop 404 retry (a -> 429, b -> 404) retries on c and succeeds", async () => {
    const state = seededState("gem", [LIVE_MODEL]);
    const r = await rig(
      (_c, who) => {
        if (who === "a") return limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { model: LIVE_MODEL, quotaResetDelay: "1h" })]);
        if (who === "b") return notFound(NOT_FOUND_OBJECT);
        return ok(`from ${who}`);
      },
      { members: ["a", "b", "c"], extraDeps: { geminiState: state } },
    );

    const res = await r.call(LIVE_MODEL);
    expect(res.status).toBe(200);
    expect(await answerBody(res)).toBe("from c");
    expect(r.who()).toEqual(["a", "b", "c"]);
  });

  test("failover-loop 404 retry (a -> 429, b -> 404, c -> 429) marks b tried so d serves next without re-picking b", async () => {
    const state = seededState("gem", [LIVE_MODEL]);
    const r = await rig(
      (_c, who) => {
        if (who === "a" || who === "c") return limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { model: LIVE_MODEL, quotaResetDelay: "1h" })]);
        if (who === "b") return notFound(NOT_FOUND_OBJECT);
        return ok(`from ${who}`);
      },
      { members: ["a", "b", "c", "d"], extraDeps: { geminiState: state } },
    );

    const res = await r.call(LIVE_MODEL);
    expect(res.status).toBe(200);
    expect(await answerBody(res)).toBe("from d");
    expect(r.who()).toEqual(["a", "b", "c", "d"]);
  });

  test("failover-loop 404 retry error continues failover to d or preserves cur (a's 429) when no member remains", async () => {
    const state = seededState("gem", [LIVE_MODEL]);
    const rWithD = await rig(
      (_c, who) => {
        if (who === "a") return limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { model: LIVE_MODEL, quotaResetDelay: "1h" })]);
        if (who === "b") return notFound(NOT_FOUND_OBJECT);
        if (who === "c") throw new Error("connect ECONNRESET");
        return ok(`from ${who}`);
      },
      { members: ["a", "b", "c", "d"], extraDeps: { geminiState: state } },
    );

    const resWithD = await rWithD.call(LIVE_MODEL);
    expect(resWithD.status).toBe(200);
    expect(await answerBody(resWithD)).toBe("from d");
    expect(rWithD.who()).toEqual(["a", "b", "c", "d"]);

    const rNoD = await rig(
      (_c, who) => {
        if (who === "a") return limitBody(429, "RESOURCE_EXHAUSTED", [INFO("QUOTA_EXHAUSTED", { model: LIVE_MODEL, quotaResetDelay: "1h" })]);
        if (who === "b") return notFound(NOT_FOUND_OBJECT);
        throw new Error("connect ECONNRESET");
      },
      { members: ["a", "b", "c"], extraDeps: { geminiState: state } },
    );

    const resNoD = await rNoD.call(LIVE_MODEL);
    expect(resNoD.status).toBe(429);
    expect(rNoD.who()).toEqual(["a", "b", "c"]);
  });

  test("Gemini 403 request log omits raw upstream.message", async () => {
    const state = seededState("gem", [LIVE_MODEL]);
    const body = errBody(403, "PERMISSION_DENIED", [INFO("OTHER")], "sensitive upstream 403 detail");
    const r = await rig(
      () => new Response(body, { status: 403, headers: { "content-type": "application/json" } }),
      { members: ["a"], extraDeps: { geminiState: state } },
    );

    const res = await r.call(LIVE_MODEL);
    expect(res.status).toBe(403);
    const reqLog = r.logs.find((l) => l.event === "request")!;
    expect(reqLog.upstream).toEqual({ code: "403" });
    expect(JSON.stringify(r.logs)).not.toContain("sensitive upstream 403 detail");
  });
});
