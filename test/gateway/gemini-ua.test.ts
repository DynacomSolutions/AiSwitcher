import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { geminiUaKind, geminiUaRetryAllowed, geminiUserAgent } from "../../src/gateway/gemini-ua.ts";
import { postJson } from "../../src/gateway/gemini-quota.ts";
import { fetchMemberList } from "../../src/gateway/models-union.ts";
import { availableModelsRequest, mapAvailableModels } from "../../src/gateway/gemini-wire.ts";
import { geminiAdapter } from "../../src/gateway/providers/gemini.ts";
import { ANTIGRAVITY_CLIENT_USER_AGENT, ANTIGRAVITY_USER_AGENT } from "../../src/identities/gemini-oauth.ts";

const cred = { identity: "member-a", accessToken: "tok-a-SYNTHETIC_FIXTURE", projectId: "SYNTHETIC_FIXTURE-proj" };
const CLI = "antigravity/cli/1.5.20 (aidev_client; os_type=linux; arch=amd64; cl=1031873201; auth_method=consumer)";
const OLD = "antigravity/1.0";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const SUMMARY = { groups: [{ buckets: [{ bucketId: "gemini-5h", window: "5h", remainingFraction: 0.5, resetTime: "2026-11-30T12:00:00Z" }] }] };
const VALIDATION = { error: { code: 403, status: "PERMISSION_DENIED", message: "Verify your account to continue", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "VALIDATION_REQUIRED" }] } };

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.AIS_GATEWAY_GEMINI_USER_AGENT;
  delete process.env.AIS_GATEWAY_GEMINI_USER_AGENT;
});
afterEach(() => {
  if (saved === undefined) delete process.env.AIS_GATEWAY_GEMINI_USER_AGENT;
  else process.env.AIS_GATEWAY_GEMINI_USER_AGENT = saved;
});

describe("the User-Agent of the gateway's own reads is chosen for each kind of call", () => {
  test("the constants are the proved strings", () => {
    expect(ANTIGRAVITY_CLIENT_USER_AGENT).toBe(CLI);
    expect(ANTIGRAVITY_USER_AGENT).toBe(OLD);
  });

  test("list: the CLI string (the full catalogue); summary: antigravity/1.0; there is no generation string", () => {
    expect(geminiUserAgent("list", {})).toBe(CLI);
    expect(geminiUserAgent("summary", {})).toBe(OLD);
    expect(Object.keys(geminiAdapter.authHeaders(cred, new Headers()))).toEqual(["authorization"]);
  });

  test("the env override wins for both kinds", () => {
    const env = { AIS_GATEWAY_GEMINI_USER_AGENT: " custom-client/9 " };
    for (const kind of ["list", "summary"] as const) expect(geminiUserAgent(kind, env)).toBe("custom-client/9");
  });

  test("a client call keeps the User-Agent of the client: the adapter sets the credential header and nothing else", async () => {
    const { upstreamHeaders } = await import("../../src/gateway/app.ts");
    for (const ua of [CLI, OLD, "some-other-client/3"]) {
      const headers = upstreamHeaders(geminiAdapter, cred, new Headers({ "user-agent": ua }));
      expect(headers.get("user-agent")).toBe(ua);
      expect(headers.get("authorization")).toBe(`Bearer ${cred.accessToken}`);
    }
    // The request log names the kind of the client's string, never the string itself.
    expect(geminiUaKind(CLI)).toBe("client-1.5.20");
    expect(geminiUaKind(OLD)).toBe("antigravity-1.0");
    expect(geminiUaKind("some-other-client/3")).toBe("other");
    expect(geminiUaKind(undefined)).toBeUndefined();
  });

  test("the model list call sends the CLI string", async () => {
    const seen: string[] = [];
    const fake = (async (_url: string | URL | Request, init?: RequestInit) => {
      seen.push(new Headers(init?.headers).get("user-agent") ?? "");
      return json({ models: { "zz-model-one": { displayName: "One" } } });
    }) as unknown as typeof fetch;
    const res = await fetchMemberList({ fetch: fake } as never, geminiAdapter, cred, "https://example.test/v1internal:fetchAvailableModels", new Headers(), new AbortController().signal);
    expect(res.status).toBe(200);
    expect(seen).toEqual([CLI]);
    expect(JSON.parse(availableModelsRequest(cred.projectId).body)).toEqual({ project: cred.projectId });
  });
});

describe("the antigravity/1.0 retry allow-list", () => {
  test("holds retrieveUserQuotaSummary and no generation, list or login method", () => {
    expect(geminiUaRetryAllowed("retrieveUserQuotaSummary")).toBe(true);
    for (const m of ["streamGenerateContent", "generateContent", "fetchAvailableModels", "loadCodeAssist", "countTokens", ""]) expect(geminiUaRetryAllowed(m)).toBe(false);
  });
});

describe("the quota summary call", () => {
  const rig = (answer: (ua: string) => Response) => {
    const seen: string[] = [];
    const fake = (async (_url: string | URL | Request, init?: RequestInit) => {
      const ua = new Headers(init?.headers).get("user-agent") ?? "";
      seen.push(ua);
      return answer(ua);
    }) as unknown as typeof fetch;
    return { fake, seen };
  };

  test("by default it sends antigravity/1.0 and makes one call", async () => {
    const r = rig(() => json(SUMMARY));
    const res = await postJson(cred, "retrieveUserQuotaSummary", "{}", r.fake);
    expect(res.ok).toBe(true);
    expect(r.seen).toEqual([OLD]);
  });

  test("a 403 VALIDATION_REQUIRED for the CLI string is retried once with antigravity/1.0 and returns the buckets", async () => {
    const r = rig((ua) => (ua === CLI ? json(VALIDATION, 403) : json(SUMMARY)));
    const res = await postJson(cred, "retrieveUserQuotaSummary", "{}", r.fake, undefined, CLI);
    expect(res.ok).toBe(true);
    expect(r.seen).toEqual([CLI, OLD]);
  });

  test("a 403 VALIDATION_REQUIRED for antigravity/1.0 is final: one call", async () => {
    const r = rig(() => json(VALIDATION, 403));
    const res = await postJson(cred, "retrieveUserQuotaSummary", "{}", r.fake);
    expect(res.ok).toBe(false);
    expect(r.seen).toEqual([OLD]);
  });

  test("with the override set the call is not retried", async () => {
    process.env.AIS_GATEWAY_GEMINI_USER_AGENT = CLI;
    const r = rig(() => json(VALIDATION, 403));
    const res = await postJson(cred, "retrieveUserQuotaSummary", "{}", r.fake, undefined, CLI);
    expect(res.ok).toBe(false);
    expect(r.seen).toEqual([CLI]);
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
