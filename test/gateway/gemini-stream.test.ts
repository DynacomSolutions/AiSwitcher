import { describe, expect, test } from "bun:test";
import { createGatewayApp, REPLAY_LIMIT_BYTES, type GatewayDeps } from "../../src/gateway/app.ts";
import { GeminiState } from "../../src/gateway/gemini-state.ts";
import { rewriteGeminiBody, type RewriteOptions, type StreamFault } from "../../src/gateway/gemini-stream.ts";
import { generateEnvelopeHead, generateEnvelopeStart, levelModelId, wrapGenerate } from "../../src/gateway/gemini-wire.ts";
import { LedgerBuffer } from "../../src/gateway/ledger-buffer.ts";
import { noopMetrics } from "../../src/gateway/metrics.ts";
import { geminiAdapter } from "../../src/gateway/providers/gemini.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { generateToken } from "../../src/gateway/tokens.ts";
import type { GatewayApp } from "../../src/gateway/types.ts";

const PROJECT = "SYNTHETIC_FIXTURE-gemini-project-0001";
const CACHED = "SYNTHETIC_FIXTURE-cached-project-0002";
const enc = new TextEncoder();
const dec = new TextDecoder();

/** The body as a stream cut into pieces of `sizes` bytes (the last size repeats). */
function chunked(bytes: Uint8Array, sizes: number[]): ReadableStream<Uint8Array> {
  let at = 0;
  let k = 0;
  return new ReadableStream({
    pull(c) {
      if (at >= bytes.length) return c.close();
      const size = sizes[Math.min(k++, sizes.length - 1)] as number;
      c.enqueue(bytes.slice(at, at + size));
      at += size;
    },
  });
}

class Fault extends Error {
  constructor(readonly fault: StreamFault) {
    super("refused");
  }
}

const opts = (over: Partial<RewriteOptions> = {}): RewriteOptions => ({ mode: "code-assist", project: PROJECT, fail: (fault) => new Fault(fault), ...over });

/** The rewritten body, or the fault that stopped it. */
async function run(text: string | Uint8Array, sizes: number[], over: Partial<RewriteOptions> = {}): Promise<string | StreamFault> {
  const bytes = typeof text === "string" ? enc.encode(text) : text;
  try {
    return dec.decode(await new Response(rewriteGeminiBody(chunked(bytes, sizes), opts(over))).arrayBuffer());
  } catch (err) {
    if (err instanceof Fault) return err.fault;
    throw err;
  }
}

/** Every split of the body into two pieces, plus one byte at a time: the answer must not depend on where the chunks end. */
async function everySplit(text: string, over: Partial<RewriteOptions> = {}): Promise<Array<string | StreamFault>> {
  const bytes = enc.encode(text);
  const out: Array<string | StreamFault> = [await run(bytes, [1], over)];
  for (let cut = 1; cut < bytes.length; cut++) out.push(await run(bytes, [cut, bytes.length], over));
  return out;
}

const allEqual = (results: Array<string | StreamFault>, expected: string | StreamFault): void => {
  for (const r of results) expect(r).toEqual(expected);
};

describe("streaming Code Assist rewrite", () => {
  test("a leading project is replaced, at every chunk split (mid-key, mid-escape, mid-value)", async () => {
    const body = `{"project":"${CACHED}","requestId":"r-1","request":{"contents":[{"parts":[{"text":"a \\"q\\" \\u00e9 \\\\"}]}]},"model":"models/m"}`;
    allEqual(await everySplit(body), `{"project":"${PROJECT}","requestId":"r-1","request":{"contents":[{"parts":[{"text":"a \\"q\\" \\u00e9 \\\\"}]}]},"model":"models/m"}`);
  });

  test("a project in the middle or at the end is replaced where it stands", async () => {
    const body = ' { "a" : [1, 2.5e3, true, null, {"x":"y"}] ,\n "project" : "old" , "z":{"project":"nested"} } ';
    allEqual(await everySplit(body), `{"a":[1, 2.5e3, true, null, {"x":"y"}],"project":"${PROJECT}","z":{"project":"nested"}}`);
  });

  test("a project spelled with an escape counts as the project key", async () => {
    allEqual(await everySplit('{"pro\\u006aect":"old","a":1}'), `{"project":"${PROJECT}","a":1}`);
    allEqual(await everySplit('{"project":"old","pro\\u006aect":"old2"}'), { kind: "duplicate" });
  });

  test("a model call with no project gets it as the last member; an empty object gets it alone", async () => {
    allEqual(await everySplit('{"requestId":"r","request":{"project":"nested"},"model":"models/m"}', { insert: true }), `{"requestId":"r","request":{"project":"nested"},"model":"models/m","project":"${PROJECT}"}`);
    allEqual(await everySplit("{ }", { insert: true }), `{"project":"${PROJECT}"}`);
  });

  test("a method that is no model call passes without a project", async () => {
    allEqual(await everySplit('{"metadata":{"ideType":"X"}}'), '{"metadata":{"ideType":"X"}}');
  });

  test("a project that is not a string is refused", async () => {
    for (const v of ["null", "1", "true", "{}", '["a"]']) allEqual(await everySplit(`{"model":"m","project":${v}}`, { insert: true }), { kind: "refuse" });
  });

  test("a repeated top-level project is refused; a nested one is not", async () => {
    allEqual(await everySplit(`{"project":"${PROJECT}","project":"${CACHED}","a":1}`), { kind: "duplicate" });
    allEqual(await everySplit(`{"project":"${CACHED}","a":1,"project":"${PROJECT}"}`, { insert: true }), { kind: "duplicate" });
    allEqual(await everySplit('{"request":{"project":"a","project":"b"},"project":"c"}'), `{"request":{"project":"a","project":"b"},"project":"${PROJECT}"}`);
  });

  test("a body that is not one strict JSON object is refused", async () => {
    for (const bad of ['["a"]', '{"a":1,}', "{'a':1}", '{"a":1} x', '{"a":1', '{"a" 1}', '{"a":01x}', '{"a":"\\q"}', '{"a":tru}', "42", '{"a":"\n"}', '{"a":1}}']) {
      expect(await run(bad, [3])).toEqual({ kind: "invalid" });
    }
    expect(await run(new Uint8Array([0xef, 0xbb, 0xbf, ...enc.encode('{"a":1}')]), [2])).toEqual({ kind: "refuse" });
    expect(await run(new Uint8Array([...enc.encode('{"a":"'), 0xff, ...enc.encode('"}')]), [2])).toEqual({ kind: "refuse" });
  });

  test("an empty body passes as it came", async () => {
    expect(await run("", [1], { insert: true })).toBe("");
  });

  test("a stored resource in a Code Assist body is refused (fileUri), under any key case and escape", async () => {
    for (const uri of ["files/abc", "gs://bucket/x", "cachedContents/abc", " files/abc "]) {
      allEqual(await everySplit(`{"request":{"contents":[{"parts":[{"fileData":{"file_uri":"${uri}"}}]}]},"model":"m"}`), { kind: "stored", family: "files", slug: "unowned_file_reference" });
    }
    allEqual(await everySplit('{"a":{"file\\u0055ri":"gs://b/x"}}'), { kind: "stored", family: "files", slug: "unowned_file_reference" });
    // An ordinary URL is fine.
    allEqual(await everySplit('{"a":{"fileUri":"https://example.com/a.png"}}'), '{"a":{"fileUri":"https://example.com/a.png"}}');
  });

  test("a large nested blob passes in bounded memory and byte for byte", async () => {
    const blob = "A".repeat(40 * 1024 * 1024);
    const text = `{"project":"${CACHED}","request":{"contents":[{"parts":[{"inlineData":{"mimeType":"video/mp4","data":"${blob}"}}]}]},"model":"models/m"}`;
    const bytes = enc.encode(text);
    let biggestPiece = 0;
    const out = rewriteGeminiBody(chunked(bytes, [64 * 1024]), opts()).pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(c, ctrl) {
          biggestPiece = Math.max(biggestPiece, c.length);
          ctrl.enqueue(c);
        },
      }),
    );
    const got = new Uint8Array(await new Response(out).arrayBuffer());
    expect(got.length).toBe(bytes.length - CACHED.length + PROJECT.length);
    expect(dec.decode(got.subarray(0, 120))).toBe(`{"project":"${PROJECT}","request":{"contents":[{"parts":[{"inlineData":{"mimeType":"video/mp4","data":"AAAA`.slice(0, 120));
    expect(biggestPiece).toBeLessThanOrEqual(64 * 1024);
  });
});

describe("streaming public wrap", () => {
  const head = generateEnvelopeHead("gemini-synthetic-1", PROJECT, "agent/SYNTHETIC_FIXTURE-rid");
  const pub = (over: Partial<RewriteOptions> = {}): Partial<RewriteOptions> => ({ mode: "public", head, ...over });

  test("the client's object goes under request, the envelope keys it carried are dropped, at every split", async () => {
    const body = `{"contents":[{"parts":[{"text":"hi"}]}],"model":"x","project":"${CACHED}","labels":{"a":"b"},"requestId":"r","generationConfig":{"temperature":0.2}}`;
    const expected = dec.decode((wrapGenerate("gemini-synthetic-1", PROJECT, enc.encode(body), "agent/SYNTHETIC_FIXTURE-rid") as { body: Uint8Array }).body);
    for (const r of await everySplit(body, pub())) {
      expect(typeof r).toBe("string");
      // The buffered form writes the parsed object again; the streamed form passes the bytes it keeps. Both parse to the same value.
      expect(JSON.parse(r as string)).toEqual(JSON.parse(expected));
    }
  });

  test("a stored resource is refused wherever the schema reads it", async () => {
    const files: StreamFault = { kind: "stored", family: "files", slug: "unowned_file_reference" };
    allEqual(await everySplit('{"contents":[{"role":"user","parts":[{"fileData":{"fileUri":"x"}}]}]}', pub()), files);
    allEqual(await everySplit('{"systemInstruction":{"parts":[{"file_data":{}}]}}', pub()), files);
    allEqual(await everySplit('{"contents":[{"parts":[{"functionResponse":{"name":"f","parts":[{"fileData":{}}]}}]}]}', pub()), files);
    allEqual(await everySplit('{"generateContentRequest":{"contents":[{"parts":[{"fileData":{}}]}]}}', pub()), files);
    allEqual(await everySplit('{"cachedContent":"cachedContents/x","contents":[]}', pub()), { kind: "stored", family: "cachedContents" });
    allEqual(await everySplit('{"cached_content":"x"}', pub()), { kind: "stored", family: "cachedContents" });
    allEqual(await everySplit('{"tools":[{"fileSearch":{}}]}', pub()), { kind: "stored", family: "corpora" });
    allEqual(await everySplit('{"tools":[{"retrieval":{}}]}', pub()), { kind: "stored", family: "corpora" });
  });

  test("a function argument or a schema named fileData is not a file reference", async () => {
    const body = '{"contents":[{"parts":[{"functionCall":{"name":"f","args":{"fileData":"x"}}}]}],"tools":[{"functionDeclarations":[{"name":"fileSearch","parameters":{"fileData":{}}}]}]}';
    for (const r of await everySplit(body, pub())) expect(typeof r).toBe("string");
  });

  test("a body nested too deeply to check is refused", async () => {
    let deep = '{"fileData":{}}';
    for (let i = 0; i < 8; i++) deep = `{"functionResponse":{"parts":[${deep}]}}`;
    expect(await run(`{"contents":[{"parts":[${deep}]}]}`, [7], pub())).toEqual({ kind: "stored", family: "files", slug: "file_scan_limit" });
  });

  test("an empty or non-object body is refused", async () => {
    expect(await run("", [1], pub())).toEqual({ kind: "empty" });
    expect(await run("[1]", [1], pub())).toEqual({ kind: "invalid" });
  });
});

describe("streaming public wrap: the model follows the request, with the thinking level", () => {
  const known = new Set(["gemini-4-neon", "gemini-4-neon-medium", "gemini-4-neon-low"]);
  const start = generateEnvelopeStart(PROJECT, "agent/SYNTHETIC_FIXTURE-rid");
  const wrap = (over: Partial<RewriteOptions> = {}): Partial<RewriteOptions> => ({ mode: "public", head: start, model: { base: "gemini-4-neon", known }, ...over });
  const modelOf = (r: string | StreamFault): unknown => (typeof r === "string" ? (JSON.parse(r) as { model?: unknown }).model : r);
  const big = "A".repeat(5000);

  test("the level before and after a large payload, at every split, picks the level model", async () => {
    const before = `{"generationConfig":{"thinkingConfig":{"thinkingLevel":"medium"}},"contents":[{"parts":[{"inlineData":{"data":"${big}"}}]}]}`;
    const after = `{"contents":[{"parts":[{"inlineData":{"data":"${big}"}}]}],"generationConfig":{"thinkingConfig":{"thinkingLevel":"medium"}}}`;
    for (const body of [before, after]) {
      const seen: string[] = [];
      const results = [await run(enc.encode(body), [1], wrap({ onModel: (m) => seen.push(m) }))];
      for (const cut of [1, 7, 33, 2500, 5100]) results.push(await run(enc.encode(body), [cut, body.length], wrap({ onModel: (m) => seen.push(m) })));
      for (const r of results) {
        expect(modelOf(r)).toBe("gemini-4-neon-medium");
        expect(r as string).toEndWith('},"model":"gemini-4-neon-medium"}');
      }
      expect(seen).toEqual(results.map(() => "gemini-4-neon-medium"));
    }
  });

  test("snake case keys, an upper case level, escapes and a repeated key follow levelModelId", async () => {
    const cases: Array<[string, string]> = [
      ['{"generation_config":{"thinking_config":{"thinking_level":"LOW"}}}', "gemini-4-neon-low"],
      ['{"generationConfig":{"thinkingConfig":{"thinkingLevel":"medium"}},"generation_config":{"thinking_config":{"thinking_level":"low"}}}', "gemini-4-neon-medium"],
      ['{"generationConfig":{"thinkingConfig":{"thinkingLevel":null,"thinking_level":"low"}}}', "gemini-4-neon-low"],
      ['{"generationConfig":{"thinkingConfig":{"thinkingLevel":"medi\u0075m"}}}', "gemini-4-neon-medium"],
      ['{"generationConfig":{"thinkingConfig":{"thinkingLevel":"low"}},"generationConfig":{"temperature":1}}', "gemini-4-neon"],
      ['{"generationConfig":{"thinkingConfig":{"thinkingLevel":"low","thinkingLevel":"medium"}}}', "gemini-4-neon-medium"],
    ];
    for (const [body, expected] of cases) for (const r of await everySplit(body, wrap())) expect(modelOf(r)).toBe(expected);
  });

  test("no level, an unlisted level, a level that is not a word, a nested level and a non-object config keep the base model", async () => {
    const bodies = [
      '{"contents":[]}',
      '{"generationConfig":{"thinkingConfig":{"thinkingLevel":"high"}}}',
      '{"generationConfig":{"thinkingConfig":{"thinkingLevel":"me dium"}}}',
      '{"generationConfig":{"thinkingConfig":{"thinkingLevel":5}}}',
      `{"generationConfig":{"thinkingConfig":{"thinkingLevel":"${"m".repeat(400)}"}}}`,
      '{"generationConfig":{"thinkingConfig":{"includeThoughts":true}}}',
      '{"generationConfig":"x","contents":[]}',
      '{"generationConfig":{"thinkingConfig":[]}}',
      '{"contents":[{"generationConfig":{"thinkingConfig":{"thinkingLevel":"medium"}}}]}',
      '{"tools":[{"x":{"generationConfig":{"thinkingConfig":{"thinkingLevel":"medium"}}}}]}',
    ];
    for (const body of bodies) for (const r of await run(enc.encode(body), [3], wrap()).then((x) => [x])) expect(modelOf(r)).toBe("gemini-4-neon");
  });

  test("it agrees with the buffered levelModelId on every case", async () => {
    const bodies = [
      '{"generationConfig":{"thinkingConfig":{"thinkingLevel":"medium"}}}',
      '{"generation_config":{"thinking_config":{"thinking_level":"Low"}}}',
      '{"generationConfig":{"thinkingConfig":{"thinkingLevel":"high"}}}',
      '{"contents":[]}',
    ];
    for (const body of bodies) expect(modelOf(await run(enc.encode(body), [2], wrap()))).toBe(levelModelId("gemini-4-neon", enc.encode(body), known));
  });

  test("a client model key is still dropped; the closing brace is held back until the body is sound", async () => {
    expect(modelOf(await run('{"model":"evil","generationConfig":{"thinkingConfig":{"thinkingLevel":"low"}}}', [4], wrap()))).toBe("gemini-4-neon-low");
    const r = await run('{"generationConfig":{"thinkingConfig":{"thinkingLevel":"low"}},"contents":[', [5], wrap());
    expect(r).toEqual({ kind: "invalid" });
    // Nothing that ends the envelope has been written when the body breaks.
    const out: string[] = [];
    const reader = rewriteGeminiBody(chunked(enc.encode('{"generationConfig":{"thinkingConfig":{"thinkingLevel":"low"}}'), [5]), opts(wrap())).getReader();
    try {
      for (;;) {
        const x = await reader.read();
        if (x.done) break;
        out.push(dec.decode(x.value));
      }
    } catch {
      /* the stream fails */
    }
    expect(out.join("")).not.toContain('"model"');
  });

  test("the thinking level is read in bounded memory", async () => {
    const body = `{"contents":[{"parts":[{"inlineData":{"data":"${"A".repeat(2_000_000)}"}}]}],"generationConfig":{"thinkingConfig":{"thinkingLevel":"low"}}}`;
    expect(modelOf(await run(enc.encode(body), [65536], wrap()))).toBe("gemini-4-neon-low");
  });

  test("Code Assist: the top-level model of the body is reported, without the models/ prefix", async () => {
    const seen: string[] = [];
    const r = await run('{"project":"p","request":{"model":"inner"},"model":"models/gemini-synthetic-1"}', [3], { onModel: (m) => seen.push(m) });
    expect(typeof r).toBe("string");
    expect(seen).toEqual(["gemini-synthetic-1"]);
  });
});

describe("gemini adapter prepareStream", () => {
  const cred = { identity: "a", accessToken: "tok-SYNTHETIC_FIXTURE", projectId: PROJECT };
  const read = async (s: ReadableStream<Uint8Array>): Promise<string> => dec.decode(await new Response(s).arrayBuffer());
  const prepare = (rest: string, body: string, headers?: Headers) => {
    const p = geminiAdapter.prepareStream!({ cred, method: "POST", rest, search: "?alt=sse", body: chunked(enc.encode(body), [5]), ...(headers ? { headers } : {}) });
    if (!p || "refuse" in p) throw new Error("no stream");
    return p;
  };

  test("Code Assist: the project is the member's, the content type is JSON, no length", async () => {
    const p = prepare("/v1internal:streamGenerateContent", `{"project":"${CACHED}","request":{}}`);
    expect(p.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
    expect(p.setHeaders).toEqual({ "content-type": "application/json" });
    expect(await read(p.body)).toBe(`{"project":"${PROJECT}","request":{}}`);
    expect(p.fault()).toBeUndefined();
  });

  test("Code Assist: a content encoding is refused, and so is a member with no project", () => {
    for (const enc2 of ["gzip", "br"]) {
      const r = geminiAdapter.prepareStream!({ cred, method: "POST", rest: "/v1internal:streamGenerateContent", search: "", body: chunked(enc.encode("{}"), [1]), headers: new Headers({ "content-encoding": enc2 }) });
      expect(r).toMatchObject({ refuse: { status: 415, slug: "unsupported_content_encoding" } });
    }
    expect(geminiAdapter.prepareStream!({ cred, method: "POST", rest: "/v1internal:streamGenerateContent", search: "", body: chunked(enc.encode("{}"), [1]), headers: new Headers({ "content-encoding": "identity" }) })).not.toHaveProperty("refuse");
    expect(geminiAdapter.prepareStream!({ cred: { ...cred, projectId: undefined }, method: "POST", rest: "/v1internal:loadCodeAssist", search: "", body: chunked(enc.encode("{}"), [1]) })).toMatchObject({ refuse: { status: 502, slug: "no_project" } });
    expect(geminiAdapter.prepareStream!({ cred, method: "GET", rest: "/v1internal:loadCodeAssist", search: "", body: chunked(enc.encode("{}"), [1]) })).toBeUndefined();
  });

  test("Code Assist: a fault in the body fails the stream and gives the refusal", async () => {
    const dup = prepare("/v1internal:streamGenerateContent", `{"project":"a","project":"b"}`);
    await expect(read(dup.body)).rejects.toThrow();
    expect(dup.fault()).toMatchObject({ refuse: { status: 400, slug: "duplicate_project" } });
    const bad = prepare("/v1internal:loadCodeAssist", `{"project":1}`);
    await expect(read(bad.body)).rejects.toThrow();
    expect(bad.fault()).toMatchObject({ refuse: { status: 502, slug: "unsupported_request_body" } });
    const stored = prepare("/v1internal:generateContent", `{"a":{"fileUri":"files/x"}}`);
    await expect(read(stored.body)).rejects.toThrow();
    expect(stored.fault()).toMatchObject({ refuse: { status: 403, slug: "unowned_file_reference", family: "files" } });
  });

  test("public: the envelope wraps the streamed body; countTokens cannot stream", async () => {
    const p = prepare("/v1beta/models/gemini-synthetic-1:streamGenerateContent", '{"contents":[{"parts":[{"text":"hi"}]}]}');
    expect(p.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
    expect(p.ownHeaders?.["content-type"]).toBe("application/json");
    const out = JSON.parse(await read(p.body)) as Record<string, unknown>;
    expect(out).toMatchObject({ project: PROJECT, model: "gemini-synthetic-1", request: { contents: [{ parts: [{ text: "hi" }] }] } });
    expect(Object.keys(out).at(-1)).toBe("model"); // the model follows the request
    expect(String(out.requestId)).toStartWith("agent/");
    expect(geminiAdapter.prepareStream!({ cred, method: "POST", rest: "/v1beta/models/gemini-synthetic-1:countTokens", search: "", body: chunked(enc.encode("{}"), [1]) })).toMatchObject({ refuse: { status: 413, slug: "body_too_large" } });
    expect(geminiAdapter.prepareStream!({ cred, method: "GET", rest: "/v1beta/models/gemini-synthetic-1:streamGenerateContent", search: "", body: chunked(enc.encode("{}"), [1]) })).toBeUndefined();
  });
});

/** A one-member pool gateway whose fake upstream reads each request body to the end (as a real upstream does). */
async function rig(known?: ReadonlySet<string>) {
  const calls: Array<{ url: string; headers: Headers; body: string; failed?: true }> = [];
  const store = new MemoryGatewayStore();
  const ledger = new LedgerBuffer(store, { max: 100, flushMs: 3_600_000 });
  const app: GatewayApp = { name: "gem", owner: "o", namespace: "ns", provider: "gemini", style: "gemini", target: { kind: "pool" }, state: "active", createdAt: "2026-11-01T00:00:00.000Z" };
  const t = generateToken();
  await store.putApp(app);
  await store.addToken({ app: app.name, prefix: t.prefix, hash: t.hash, createdAt: "2026-11-29T08:00:00.000Z" });
  class OpenModels extends GeminiState {
    override async liveModels(): Promise<Set<string> | undefined> {
      return (known as Set<string> | undefined) ?? ({ has: () => true } as unknown as Set<string>);
    }
  }
  const deps: GatewayDeps = {
    store,
    ledger,
    creds: {
      get: async (_p: string, identity: string) => ({ identity, accessToken: `tok-${identity}-SYNTHETIC_FIXTURE`, projectId: PROJECT }),
      refreshAfter401: async () => {
        throw new Error("no refresh in this rig");
      },
    } as unknown as GatewayDeps["creds"],
    usageFor: async () => undefined,
    poolMembers: async () => ["a"],
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      let body = "";
      const sent = init?.body;
      const entry: { url: string; headers: Headers; body: string; failed?: true } = { url, headers, body };
      calls.push(entry);
      try {
        if (sent instanceof ReadableStream) {
          // Keep the head and the tail of the body only: the body itself is far too big to keep.
          const reader = (sent as ReadableStream<Uint8Array>).getReader();
          let total = 0;
          let head = "";
          let tail = "";
          for (;;) {
            const r = await reader.read();
            if (r.done) break;
            total += r.value.length;
            if (head.length < 400) head += dec.decode(r.value.subarray(0, 400));
            tail = (tail + dec.decode(r.value.subarray(Math.max(0, r.value.length - 200)))).slice(-200);
          }
          body = `${head.slice(0, 400)}…${tail}`;
          entry.body = `${total}|${body}`;
        } else body = typeof sent === "string" ? sent : sent ? dec.decode(sent as Uint8Array) : "";
        if (!(sent instanceof ReadableStream)) entry.body = body;
      } catch (err) {
        entry.failed = true;
        throw err;
      }
      return new Response(`data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ text: "ok" }] } }] }, traceId: "t" })}\n\n`, { headers: { "content-type": "text/event-stream" } });
    }) as unknown as typeof fetch,
    now: () => new Date("2026-11-29T08:00:00.000Z"),
    metrics: noopMetrics,
    log: () => {},
    sleep: async () => {},
    geminiState: new OpenModels(),
  };
  const gw = createGatewayApp(deps);
  return {
    calls,
    call: (path: string, init: RequestInit) => gw.request(`http://gw.test${path}`, { ...init, headers: { authorization: `Bearer ${t.token}`, ...(init.headers as Record<string, string>) } }),
  };
}

/** A request body streamed in pieces (no content length, so it counts as streamed once it passes the replay cap). */
const bigBody = (prefix: string, suffix: string, bytes: number): ReadableStream<Uint8Array> => {
  const piece = enc.encode("A".repeat(1024 * 1024));
  let sent = 0;
  let stage = 0;
  return new ReadableStream({
    pull(c) {
      if (stage === 0) {
        c.enqueue(enc.encode(prefix));
        stage = 1;
      } else if (stage === 1) {
        c.enqueue(piece);
        sent += piece.length;
        if (sent >= bytes) stage = 2;
      } else if (stage === 2) {
        c.enqueue(enc.encode(suffix));
        stage = 3;
      } else c.close();
    },
  });
};

describe("gateway: a Gemini body over the replay cap is streamed, not refused", () => {
  const streamed = (body: ReadableStream<Uint8Array>): RequestInit => ({ method: "POST", body, duplex: "half", headers: { "content-type": "application/json" } } as RequestInit);
  const over = REPLAY_LIMIT_BYTES + 1024 * 1024;

  test("Code Assist: HTTP 200, and Google gets the member's project, not 413", async () => {
    const r = await rig();
    const res = await r.call("/gem/v1internal:streamGenerateContent?alt=sse", streamed(bigBody(`{"project":"${CACHED}","requestId":"r","request":{"contents":[{"parts":[{"inlineData":{"data":"`, '"}}]}]},"model":"models/gemini-synthetic-1"}', over)));
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('"text":"ok"');
    expect(r.calls).toHaveLength(1);
    const call = r.calls[0]!;
    expect(call.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
    expect(call.headers.get("content-length")).toBeNull();
    expect(call.headers.get("content-type")).toBe("application/json");
    expect(call.headers.get("authorization")).toBe("Bearer tok-a-SYNTHETIC_FIXTURE");
    expect(Number(call.body.split("|")[0])).toBeGreaterThan(REPLAY_LIMIT_BYTES);
    expect(call.body).toContain(`{"project":"${PROJECT}","requestId":"r"`);
    expect(call.body).not.toContain(CACHED);
    expect(call.body.endsWith('"}}]}]},"model":"models/gemini-synthetic-1"}')).toBe(true);
  }, 60_000);

  test("Code Assist: a model call with no project gets the member's project", async () => {
    const r = await rig();
    const res = await r.call("/gem/v1internal:streamGenerateContent?alt=sse", streamed(bigBody('{"requestId":"r","request":{"contents":[{"parts":[{"inlineData":{"data":"', '"}}]}]},"model":"models/gemini-synthetic-1"}', over)));
    expect(res.status).toBe(200);
    expect(r.calls[0]!.body.endsWith(`"model":"models/gemini-synthetic-1","project":"${PROJECT}"}`)).toBe(true);
  }, 60_000);

  test("public /v1beta call: HTTP 200 through the Cloud Code envelope", async () => {
    const r = await rig();
    const res = await r.call("/gem/v1beta/models/gemini-synthetic-1:streamGenerateContent?alt=sse", streamed(bigBody('{"contents":[{"parts":[{"inlineData":{"data":"', '"}}]}]}', over)));
    expect(res.status).toBe(200);
    expect(r.calls[0]!.url).toBe("https://daily-cloudcode-pa.googleapis.com/v1internal:streamGenerateContent?alt=sse");
    expect(r.calls[0]!.body).toContain(`{"project":"${PROJECT}","requestId":"agent/`);
    expect(r.calls[0]!.body).toContain('"request":{"contents":[{"parts":[{"inlineData"');
    expect(r.calls[0]!.body.endsWith('"}}]}]},"model":"gemini-synthetic-1"}')).toBe(true);
  }, 60_000);

  test("public /v1beta call: the thinking level picks the listed level model, 200 (agy capture of 1 Dec 2026, thread aafc573a)", async () => {
    const known = new Set(["gemini-4-neon", "gemini-4-neon-low", "gemini-4-neon-medium"]);
    for (const [prefix, suffix] of [
      ['{"generationConfig":{"thinkingConfig":{"thinkingLevel":"medium"}},"contents":[{"parts":[{"inlineData":{"data":"', '"}}]}]}'],
      ['{"contents":[{"parts":[{"inlineData":{"data":"', '"}}]}],"generationConfig":{"thinkingConfig":{"thinkingLevel":"MEDIUM"}}}'],
    ] as const) {
      const r = await rig(known);
      const res = await r.call("/gem/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse", streamed(bigBody(prefix, suffix, over)));
      expect(res.status).toBe(200);
      expect(r.calls).toHaveLength(1);
      expect(Number(r.calls[0]!.body.split("|")[0])).toBeGreaterThan(REPLAY_LIMIT_BYTES);
      expect(r.calls[0]!.body.endsWith('"model":"gemini-4-neon-medium"}')).toBe(true);
    }
  }, 60_000);

  test("public /v1beta call: no level, or a level that the list does not hold, keeps the base model", async () => {
    const known = new Set(["gemini-4-neon", "gemini-4-neon-low"]);
    for (const config of ["", ',"generationConfig":{"thinkingConfig":{"thinkingLevel":"medium"}}']) {
      const r = await rig(known);
      const res = await r.call("/gem/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse", streamed(bigBody('{"contents":[{"parts":[{"inlineData":{"data":"', `"}}]}]${config}}`, over)));
      expect(res.status).toBe(200);
      expect(r.calls[0]!.body.endsWith('"model":"gemini-4-neon"}')).toBe(true);
    }
  }, 60_000);

  test("a duplicate project in a streamed body is refused with 400 and no complete body reaches Google", async () => {
    const r = await rig();
    const res = await r.call("/gem/v1internal:streamGenerateContent?alt=sse", streamed(bigBody(`{"project":"${PROJECT}","request":{"data":"`, `"},"project":"${CACHED}"}`, over)));
    expect(res.status).toBe(400);
    expect(res.headers.get("x-ais-gateway-error")).toBe("duplicate_project");
    expect(r.calls.every((c) => c.failed)).toBe(true);
  }, 60_000);

  test("a stored resource in a streamed public body is refused with 403", async () => {
    const r = await rig();
    const res = await r.call("/gem/v1beta/models/gemini-synthetic-1:generateContent", streamed(bigBody('{"contents":[{"parts":[{"inlineData":{"data":"', '"}},{"fileData":{"fileUri":"files/x"}}]}]}', over)));
    expect(res.status).toBe(403);
    expect(r.calls.every((c) => c.failed)).toBe(true);
  }, 60_000);

  test("a streamed countTokens body keeps the 413 (its body is rebuilt, so it cannot stream)", async () => {
    const r = await rig();
    const res = await r.call("/gem/v1beta/models/gemini-synthetic-1:countTokens", streamed(bigBody('{"contents":[{"parts":[{"text":"', '"}]}]}', over)));
    expect(res.status).toBe(413);
    expect(r.calls).toHaveLength(0);
  }, 60_000);
});
