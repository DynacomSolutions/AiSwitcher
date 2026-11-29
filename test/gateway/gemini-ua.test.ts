import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { calibrateGeminiUserAgent, calibratedGeminiUserAgent, geminiUserAgent, resetGeminiUserAgentCalibration } from "../../src/gateway/gemini-ua.ts";
import { availableModelsRequest, mapAvailableModels } from "../../src/gateway/gemini-wire.ts";
import { geminiAdapter } from "../../src/gateway/providers/gemini.ts";
import { ANTIGRAVITY_CLIENT_USER_AGENT, ANTIGRAVITY_UA_CANDIDATES, ANTIGRAVITY_USER_AGENT } from "../../src/identities/gemini-oauth.ts";

const cred = { identity: "member-a", accessToken: "tok-a-SYNTHETIC_FIXTURE", projectId: "SYNTHETIC_FIXTURE-proj" };
const REAL = "antigravity/cli/1.5.20 (aidev_client; os_type=linux; arch=amd64; cl=1031873201; auth_method=consumer)";
const MID = "antigravity/1.5.20 linux/amd64";
const OLD = "antigravity/1.0";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const catalogue = (n: number) => ({ models: Object.fromEntries(Array.from({ length: n }, (_, i) => [`model-${i}`, { displayName: `Model ${i}` }])) });
const SUMMARY = { groups: [{ buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.5, resetTime: "2026-11-30T12:00:00Z" }] }] };

interface Seen { url: string; ua: string }
/** A fake upstream. `sizes` gives the catalogue size by User-Agent. A User-Agent in `refused` answers 403 on every call; `failing` maps a User-Agent to a status for the summary call only. */
function upstream(sizes: Record<string, number>, refused: string[] = [], failing: Record<string, number> = {}) {
  const seen: Seen[] = [];
  const fake = (async (input: string | URL | Request, init?: RequestInit) => {
    const ua = new Headers(init?.headers).get("user-agent") ?? "";
    const url = String(input);
    seen.push({ url, ua });
    if (refused.includes(ua)) return json({ error: { code: 403, status: "PERMISSION_DENIED", message: "no" } }, 403);
    if (url.endsWith(":fetchAvailableModels")) return json(catalogue(sizes[ua] ?? 0));
    if (url.endsWith(":retrieveUserQuotaSummary")) return failing[ua] !== undefined ? json({}, failing[ua]) : json(SUMMARY);
    return json({}, 404);
  }) as unknown as typeof fetch;
  return { fake, seen };
}

beforeEach(() => resetGeminiUserAgentCalibration());
afterEach(() => resetGeminiUserAgentCalibration());

describe("the real client identity of the gateway's Antigravity calls", () => {
  test("the default is the Antigravity CLI 1.5.20 string: one constant for every call", () => {
    expect(ANTIGRAVITY_CLIENT_USER_AGENT).toBe(REAL);
    expect(geminiUserAgent({})).toBe(REAL);
    expect(geminiAdapter.authHeaders(cred, new Headers())["user-agent"]).toBe(REAL);
    // The list and summary bodies are the project only, as the real client sends them.
    expect(JSON.parse(availableModelsRequest("SYNTHETIC_FIXTURE-proj").body)).toEqual({ project: "SYNTHETIC_FIXTURE-proj" });
  });

  test("the fallback list is fixed: the real identity first, the proved default last", () => {
    expect(ANTIGRAVITY_UA_CANDIDATES).toEqual([REAL, MID, OLD]);
    expect(ANTIGRAVITY_USER_AGENT).toBe(OLD);
  });
});

describe("gemini User-Agent calibration (the fallback)", () => {
  test("Google accepts the real identity: it wins at once with two calls, and the list is every model of the answer", async () => {
    const { fake, seen } = upstream({ [REAL]: 41, [MID]: 41, [OLD]: 18 });
    const lines: string[] = [];
    expect(await calibrateGeminiUserAgent({ credential: cred, fetch: fake, log: (l) => lines.push(l), env: {} })).toBe(REAL);
    expect(calibratedGeminiUserAgent()).toBe(REAL);
    expect(seen).toHaveLength(2);
    expect(seen.map((s) => new URL(s.url).host)).toEqual(["daily-cloudcode-pa.googleapis.com", "cloudcode-pa.googleapis.com"]);
    // The route sends the chosen string: the same upstream answers 41 models, and the list mapping keeps all of them.
    const ua = geminiAdapter.authHeaders(cred, new Headers())["user-agent"]!;
    const answer = await (await fake("https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels", { method: "POST", headers: { "user-agent": ua }, body: "{}" })).json();
    expect((geminiAdapter.mapList!(answer) as { models: unknown[] }).models).toHaveLength(41);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: "gemini-ua-calibrated", userAgent: REAL, models: 41 });
    expect(lines[0]).not.toContain("SYNTHETIC_FIXTURE");
    expect(lines[0]).not.toContain("SYNTHETIC_FIXTURE-proj");
  });

  test("Google refuses the real identity: the fallbacks are tried and the one with the larger catalogue wins", async () => {
    const { fake, seen } = upstream({ [MID]: 30, [OLD]: 18 }, [REAL]);
    expect(await calibrateGeminiUserAgent({ credential: cred, fetch: fake, env: {} })).toBe(MID);
    expect(seen.length).toBeLessThanOrEqual(6);
    expect(seen).toHaveLength(6);
  });

  test.each([[503], [429], [500]])("a short fault of the real identity (the summary answers %i) keeps it and tries nothing else", async (status) => {
    const { fake, seen } = upstream({ [REAL]: 41, [MID]: 30, [OLD]: 18 }, [], { [REAL]: status });
    const lines: string[] = [];
    expect(await calibrateGeminiUserAgent({ credential: cred, fetch: fake, log: (l) => lines.push(l), env: {} })).toBe(REAL);
    expect(seen).toHaveLength(2);
    for (const s of seen) expect(s.ua).toBe(REAL);
    expect(JSON.parse(lines[0]!)).toMatchObject({ userAgent: REAL, fallback: true });
    expect(geminiUserAgent({})).toBe(REAL);
  });

  test("a timeout of the real identity keeps it and tries nothing else", async () => {
    const seen: string[] = [];
    const slow = (async (_input: string | URL | Request, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("user-agent") ?? "");
      throw new DOMException("timed out", "TimeoutError");
    }) as unknown as typeof fetch;
    expect(await calibrateGeminiUserAgent({ credential: cred, fetch: slow, env: {} })).toBe(REAL);
    expect(seen).toEqual([REAL, REAL]);
  });

  test("the real identity and the middle one are refused: the proved default is chosen", async () => {
    const { fake } = upstream({ [OLD]: 18 }, [REAL, MID]);
    expect(await calibrateGeminiUserAgent({ credential: cred, fetch: fake, env: {} })).toBe(OLD);
  });

  test("no User-Agent outside the candidate list is ever sent, in any run", async () => {
    for (const refused of [[], [REAL], [REAL, MID], [REAL, MID, OLD]]) {
      resetGeminiUserAgentCalibration();
      const { fake, seen } = upstream({ [REAL]: 41, [MID]: 30, [OLD]: 18 }, refused);
      await calibrateGeminiUserAgent({ credential: cred, fetch: fake, env: {} });
      expect(seen.length).toBeLessThanOrEqual(6);
      for (const s of seen) expect(ANTIGRAVITY_UA_CANDIDATES).toContain(s.ua);
    }
  });

  test("every candidate is refused or the network is down: the real identity stays, with a fallback line", async () => {
    const down = (async () => { throw new Error("connect failed for tok-a-SYNTHETIC_FIXTURE"); }) as unknown as typeof fetch;
    const lines: string[] = [];
    expect(await calibrateGeminiUserAgent({ credential: cred, fetch: down, log: (l) => lines.push(l), env: {} })).toBe(REAL);
    expect(geminiUserAgent({})).toBe(REAL);
    expect(JSON.parse(lines[0]!)).toMatchObject({ event: "gemini-ua-calibrated", userAgent: REAL, models: 0, fallback: true });
    expect(lines[0]).not.toContain("SYNTHETIC_FIXTURE");
  });

  test("it runs once per process: a second call makes no call", async () => {
    const { fake, seen } = upstream({ [REAL]: 41 });
    await calibrateGeminiUserAgent({ credential: cred, fetch: fake, env: {} });
    const calls = seen.length;
    expect(await calibrateGeminiUserAgent({ credential: cred, fetch: fake, env: {} })).toBe(REAL);
    expect(seen).toHaveLength(calls);
  });

  test("the env override wins and no call is made", async () => {
    const { fake, seen } = upstream({ [REAL]: 41 });
    const env = { AIS_GATEWAY_GEMINI_USER_AGENT: " custom-client/9 " };
    expect(await calibrateGeminiUserAgent({ credential: cred, fetch: fake, env })).toBe("custom-client/9");
    expect(seen).toHaveLength(0);
    expect(geminiUserAgent(env)).toBe("custom-client/9");
  });

  test("no login or no project: nothing is called and the real identity stays; the skipped run is not used up", async () => {
    const { fake, seen } = upstream({ [REAL]: 41 });
    expect(await calibrateGeminiUserAgent({ credential: undefined, fetch: fake, env: {} })).toBe(REAL);
    expect(await calibrateGeminiUserAgent({ credential: { identity: "x", accessToken: "t" }, fetch: fake, env: {} })).toBe(REAL);
    expect(seen).toHaveLength(0);
    expect(await calibrateGeminiUserAgent({ credential: cred, fetch: fake, env: {} })).toBe(REAL);
    expect(seen).toHaveLength(2);
  });
});

describe("the model list comes from Google's answer only", () => {
  test("every key of the answer is listed, whatever the names; nothing is added", () => {
    const answer = {
      models: { "zz-model-one": { displayName: "One" }, "zz-model-two": { modelName: "zz-model-two-id" } },
      otherCatalogue: { "zz-model-three": { displayName: "Three" } },
      agentModelSorts: [{ groups: [{ modelIds: ["zz-model-four"] }] }],
      defaultAgentModelId: "zz-model-five",
    };
    const ids = (mapAvailableModels(answer)!.models as Array<{ name: string }>).map((m) => m.name.replace("models/", ""));
    expect(ids).toEqual(["zz-model-one", "zz-model-two-id", "zz-model-three", "zz-model-four", "zz-model-five"]);
    expect(mapAvailableModels({ models: {} })).toEqual({ models: [] });
  });

  test("no source file of the Gemini route names a model: no fixed list, no fallback list", () => {
    for (const f of ["src/gateway/gemini-ua.ts", "src/gateway/gemini-wire.ts", "src/gateway/providers/gemini.ts", "src/gateway/gemini-quota.ts"]) {
      const text = readFileSync(new URL(`../../${f}`, import.meta.url), "utf8");
      // A string literal that starts like a model id of Google, Anthropic or OpenAI (a bucket id such as "gemini-5h" is not a model).
      const literals = [...text.matchAll(/["'](?:gemini-\d(?!h\b)|claude-|gpt-|models\/gemini)[^"']*["']/g)].map((m) => m[0]);
      expect(literals).toEqual([]);
    }
  });
});
