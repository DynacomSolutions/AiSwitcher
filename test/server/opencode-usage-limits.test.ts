import { expect, test } from "bun:test";
import { createApp } from "../../src/server/app.ts";
import { consoleHaRoute } from "../../src/server/console-ha.ts";

const path = "/api/opencode/usage-limits";
const token = "SYNTHETIC_FIXTURE-console-bearer";
const host = "console.example.test";
const headers = { host, authorization: `Bearer ${token}` };
const origin = "https://opencode.example.test";
const alpha = "/synthetic/location alpha";
const beta = "/synthetic/location beta";
const checkedAt = 1_800_000_000_000;
const resetsAt = checkedAt + 86_400_000;
const google = {
  status: "available", usedPercent: 100, remainingPercent: 0, resetsAt,
  models: [{ modelID: "gemini-example", name: "Synthetic Gemini", percent: 100 }],
};
const reading = {
  status: "available", checkedAt, remainingPercent: 0, resetAt: resetsAt,
  modelShares: [{ model: "gemini-example", percent: 100 }],
};

function makeApp(upstream: (url: URL, init?: RequestInit) => Response | Promise<Response>, env: NodeJS.ProcessEnv = {
  AIS_OPENCODE_USAGE_URL: origin, AIS_OPENCODE_USAGE_DIRECTORY: alpha,
}) {
  const fakeFetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init?: RequestInit) => upstream(new URL(String(input)), init),
    { preconnect: fetch.preconnect },
  );
  return createApp({
    token, port: 47129, startedAt: checkedAt, env, allowedHosts: new Set([host]), requireBearerToken: true,
    opencodeUsageLimits: { fetch: fakeFetch, now: () => checkedAt },
  });
}

// Envelope and Google fields from OpenCode PR #70283 at e6622724.
function report(data: unknown, directory = alpha) {
  return Response.json({ location: { directory }, data });
}

test("authenticated AIS route reads only the operator-selected OpenCode location", async () => {
  let calls = 0;
  const app = makeApp((url, init) => {
    calls++;
    expect(url.origin).toBe(origin);
    expect(url.pathname).toBe("/api/experimental/usage/limits");
    expect([...url.searchParams]).toEqual([["location[directory]", alpha]]);
    expect(init?.method).toBe("GET");
    expect(init?.redirect).toBe("error");
    expect(init?.cache).toBe("no-store");
    expect([...new Headers(init?.headers)]).toEqual([["accept", "application/json"]]);
    return report({ budgets: [{ id: "synthetic-go" }], google });
  });
  expect((await app.request(path, { headers: { host } })).status).toBe(401);
  expect(calls).toBe(0);
  const result = await app.request(`${path}?identity=synthetic&location%5Bdirectory%5D=${encodeURIComponent(beta)}`, { headers });
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(await result.json()).toEqual(reading);
  expect(calls).toBe(1);
  expect(consoleHaRoute("GET", path)).toBe(true);
  expect(consoleHaRoute("POST", path)).toBe(false);
});

test("the portable console reads the same location without a host dispatcher", async () => {
  let storeReads = 0;
  const app = createApp({
    token, port: 47129, startedAt: checkedAt, allowedHosts: new Set([host]),
    ha: {
      token,
      storeSettings: () => {
        storeReads++;
        return { url: "https://gateway.example.test/admin", token, key: Buffer.from("SYNTHETIC_FIXTURE".padEnd(32, "_")) };
      },
    },
    opencodeUsageLimits: {
      env: { AIS_OPENCODE_USAGE_URL: origin, AIS_OPENCODE_USAGE_DIRECTORY: alpha },
      now: () => checkedAt,
      fetch: Object.assign(async () => report({ budgets: [], google }), { preconnect: fetch.preconnect }),
    },
  });
  storeReads = 0;
  const result = await app.request(path, { headers });
  expect(result.status).toBe(200);
  expect(await result.json()).toEqual(reading);
  expect(storeReads).toBe(0);
});

test("unconfigured or invalid settings do not contact OpenCode", async () => {
  function unexpected(): never { throw new Error("Unexpected OpenCode read"); }
  for (const env of [
    {},
    { AIS_OPENCODE_USAGE_URL: origin, AIS_OPENCODE_USAGE_DIRECTORY: "relative" },
    { AIS_OPENCODE_USAGE_URL: `${origin}/extra`, AIS_OPENCODE_USAGE_DIRECTORY: alpha },
    { AIS_OPENCODE_USAGE_URL: "http://opencode.example.test", AIS_OPENCODE_USAGE_DIRECTORY: alpha },
  ]) {
    const response = await makeApp(unexpected, env).request(path, { headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toBeNull();
  }
});

test("v2.5.1 budgets, absent connections and unsupported routes supply no Google panel", async () => {
  for (const next of [
    () => report({ budgets: [] }),
    () => report(null),
    () => new Response(null, { status: 404 }),
  ]) {
    const response = await makeApp(next).request(path, { headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toBeNull();
  }
});

test("an available reading can omit the reset and model shares", async () => {
  const app = makeApp(() => report({ budgets: [], google: {
    status: "available", usedPercent: 0, remainingPercent: 100, models: [],
  } }));
  expect(await (await app.request(path, { headers })).json()).toEqual({
    status: "available", checkedAt, remainingPercent: 100,
  });
});

test("expired or invalid readings supply no figures", async () => {
  for (const invalid of [
    { status: "unavailable" },
    { ...google, remainingPercent: null },
    { ...google, resetsAt: "SYNTHETIC_FIXTURE-invalid-reset" },
    { ...google, resetsAt: checkedAt },
    { ...google, models: [{ modelID: "gemini-example", percent: 101 }] },
  ]) {
    const app = makeApp(() => report({ budgets: [], google: invalid }));
    expect(await (await app.request(path, { headers })).json()).toEqual({ status: "unavailable" });
  }
});

test("each refresh reads again and a refusal never reuses the previous figures", async () => {
  let status = 200;
  let calls = 0;
  const app = makeApp(() => {
    calls++;
    return status === 200 ? report({ budgets: [], google }) : new Response(null, { status });
  });
  for (const value of [200, 403, 302, 429, 200]) {
    status = value;
    const response = await app.request(path, { headers });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.status).toBe(value === 200 ? 200 : 502);
    expect(await response.json()).toEqual(value === 200 ? reading : { error: "OpenCode usage limits are unavailable" });
  }
  expect(calls).toBe(5);
});

test("parallel console instances isolate locations and reject a mismatched response", async () => {
  const password = "SYNTHETIC_FIXTURE-opencode-server-password";
  const first = makeApp(() => report({ budgets: [], google }));
  let echoedDirectory = beta;
  const second = makeApp((url, init) => {
    expect(url.searchParams.get("location[directory]")).toBe(beta);
    expect(new Headers(init?.headers).get("authorization")).toBe(`Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`);
    return report({ budgets: [], google: { ...google, usedPercent: 65, remainingPercent: 35 } }, echoedDirectory);
  }, { AIS_OPENCODE_USAGE_URL: origin, AIS_OPENCODE_USAGE_DIRECTORY: beta, AIS_OPENCODE_USAGE_SERVER_PASSWORD: password });
  const [a, b] = await Promise.all([first.request(path, { headers }), second.request(path, { headers })]);
  expect(await a.json()).toEqual(reading);
  expect(await b.json()).toEqual({ ...reading, remainingPercent: 35 });
  echoedDirectory = alpha;
  const mismatch = await second.request(path, { headers });
  expect(mismatch.status).toBe(502);
  expect(await mismatch.json()).toEqual({ error: "OpenCode usage limits are unavailable" });
});
