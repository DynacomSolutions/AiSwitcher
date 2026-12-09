import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import { createApp } from "../../src/server/app.ts";
import { HttpError } from "../../src/server/types.ts";
import { registerVoiceRoutes } from "../../src/server/voice.ts";
import {
  assertPublicWebUrl,
  DEFAULT_CLUSTER_SEARCH_URL,
  extractTextFromHtml,
  fetchVoiceWebPage,
  isPublicIpAddress,
  redactVoiceWebText,
  searchVoiceWeb,
  type VoiceWebLookup,
} from "../../src/server/voice-web.ts";

const PUBLIC_IPV4 = [93, 184, 216, 34].join(".");
const PUBLIC_IPV6 = ["2606", "2800", "220", "1", "248", "1893", "25c8", "1946"].join(":");
const publicLookup: VoiceWebLookup = async () => [{ address: PUBLIC_IPV4, family: 4 }];

describe("voice web search", () => {
  test("parses SearXNG JSON, forwards categories/timeRange, strips HTML, caps snippet, rejects non-http(s) URLs, and redacts secrets", async () => {
    const requestedUrls: string[] = [];
    const fakeToken = "sk-SYNTHETIC_FIXTURE_TOKEN_9876543210";
    const longSnippet = `<b>Breaking</b> &amp; <i>live</i> update ${"x".repeat(400)} Bearer SYNTHETIC_FIXTURE_BEARER`;

    const mockFetch = (async (input: string | URL) => {
      requestedUrls.push(String(input));
      return Response.json({
        results: [
          {
            title: "<b>Headline</b> &mdash; News",
            url: "https://example.com/news/1",
            content: `${longSnippet} ${fakeToken}`,
            engine: "duckduckgo",
            publishedDate: "2026-12-09T10:00:00Z",
          },
          {
            title: "Bad scheme",
            url: "javascript:alert(1)",
            content: "should be dropped",
          },
          {
            title: "Local file",
            url: "file:///etc/passwd",
            content: "should be dropped",
          },
          {
            title: "Duplicate URL",
            url: "https://example.com/news/1",
            content: "duplicate",
          },
          {
            title: "Second valid article",
            url: "https://example.org/story/2",
            content: `Details with ${fakeToken} inside.`,
            engines: ["brave"],
          },
        ],
      });
    }) as unknown as typeof fetch;

    const result = await searchVoiceWeb(
      {
        query: "latest AI news",
        categories: "news",
        timeRange: "day",
        maxResults: 20, // capped to 8
      },
      {
        fetch: mockFetch,
        ha: true,
        env: {},
      },
    );

    expect(requestedUrls).toHaveLength(1);
    const parsedUrl = new URL(requestedUrls[0]!);
    expect(`${parsedUrl.origin}${parsedUrl.pathname}`).toBe(DEFAULT_CLUSTER_SEARCH_URL);
    expect(parsedUrl.searchParams.get("q")).toBe("latest AI news");
    expect(parsedUrl.searchParams.get("format")).toBe("json");
    expect(parsedUrl.searchParams.get("categories")).toBe("news");
    expect(parsedUrl.searchParams.get("time_range")).toBe("day");

    expect(result.query).toBe("latest AI news");
    expect(result.results).toHaveLength(2);

    expect(result.results[0]).toEqual({
      title: "Headline - News",
      url: "https://example.com/news/1",
      snippet: result.results[0]!.snippet,
      engine: "duckduckgo",
      publishedDate: "2026-12-09T10:00:00Z",
    });
    expect(result.results[0]!.snippet.length).toBeLessThanOrEqual(350);
    expect(result.results[0]!.snippet).not.toContain("<b>");
    expect(result.results[0]!.snippet).not.toContain(fakeToken);
    expect(result.results[0]!.snippet.startsWith("Breaking & live update")).toBe(true);

    expect(result.results[1]!.url).toBe("https://example.org/story/2");
    expect(result.results[1]!.engine).toBe("brave");
    expect(result.results[1]!.snippet).not.toContain(fakeToken);
    expect(result.results[1]!.snippet).toContain("[redacted]");
  });

  test("caps maxResults to 1..8 and respects AIS_VOICE_SEARCH_URL env override", async () => {
    const requestedUrls: string[] = [];
    const mockFetch = (async (input: string | URL) => {
      requestedUrls.push(String(input));
      return Response.json({
        results: Array.from({ length: 10 }, (_, idx) => ({
          title: `Result ${idx + 1}`,
          url: `https://example.com/r/${idx + 1}`,
          content: `Snippet ${idx + 1}`,
        })),
      });
    }) as unknown as typeof fetch;

    const res = await searchVoiceWeb(
      { query: "research topic", maxResults: 3 },
      {
        fetch: mockFetch,
        env: { AIS_VOICE_SEARCH_URL: "http://127.0.0.1:8080/search" },
      },
    );
    expect(requestedUrls[0]).toContain("http://127.0.0.1:8080/search?");
    expect(res.results).toHaveLength(3);
  });

  test("returns 503 when unconfigured outside cluster/HA mode and 400 on invalid inputs", async () => {
    await expect(searchVoiceWeb({ query: "hello" }, { env: {}, ha: false })).rejects.toThrow(HttpError);
    await expect(searchVoiceWeb({ query: "   " }, { env: {}, ha: true })).rejects.toThrow(HttpError);
    await expect(searchVoiceWeb({ query: "a".repeat(501) }, { env: {}, ha: true })).rejects.toThrow(HttpError);
    await expect(
      searchVoiceWeb({ query: "ok", categories: "videos" as never }, { env: {}, ha: true }),
    ).rejects.toThrow(HttpError);
    await expect(
      searchVoiceWeb({ query: "ok", timeRange: "decade" as never }, { env: {}, ha: true }),
    ).rejects.toThrow(HttpError);
  });

  test("supports categories=images, returns safe https imageUrl/thumbnailUrl, and filters unsafe image URLs", async () => {
    const requestedUrls: string[] = [];
    const rfc1918A = [10, 0, 0, 1].join(".");
    const mockFetch = (async (input: string | URL) => {
      requestedUrls.push(String(input));
      return Response.json({
        results: [
          {
            title: "Mountain Lake",
            url: "https://example.com/gallery/lake",
            img_src: "https://images.example.com/photos/lake.jpg",
            thumbnail_src: "https://thumbs.example.com/photos/lake-sm.jpg",
            content: "Scenic alpine lake",
            engine: "unsplash",
          },
          {
            title: "Unsafe image links",
            url: "https://example.org/post/2",
            img_src: "javascript:alert(1)",
            thumbnail_src: `https://${rfc1918A}/thumb.png`,
            content: "Has unsafe image URLs that must be stripped",
          },
          {
            title: "HTTP and data image links",
            url: "https://example.net/post/3",
            img_src: "http://images.example.net/insecure.jpg",
            thumbnail_src: "data:image/png;base64,AAAA",
            content: "Non-https image URLs must be stripped",
          },
          {
            title: "Image without page url",
            img_src: "https://images.example.org/direct.webp",
            thumbnail_src: "https://api.default.svc.cluster.local/thumb.webp",
            content: "Direct image result",
          },
        ],
      });
    }) as unknown as typeof fetch;

    const result = await searchVoiceWeb(
      { query: "mountain lake", categories: "images", maxResults: 8 },
      { fetch: mockFetch, ha: true, env: {} },
    );

    expect(requestedUrls).toHaveLength(1);
    expect(new URL(requestedUrls[0]!).searchParams.get("categories")).toBe("images");
    expect(result.results).toHaveLength(4);

    expect(result.results[0]).toEqual({
      title: "Mountain Lake",
      url: "https://example.com/gallery/lake",
      snippet: "Scenic alpine lake",
      engine: "unsplash",
      imageUrl: "https://images.example.com/photos/lake.jpg",
      thumbnailUrl: "https://thumbs.example.com/photos/lake-sm.jpg",
    });

    expect(result.results[1]!.url).toBe("https://example.org/post/2");
    expect(result.results[1]!.imageUrl).toBeUndefined();
    expect(result.results[1]!.thumbnailUrl).toBeUndefined();

    expect(result.results[2]!.url).toBe("https://example.net/post/3");
    expect(result.results[2]!.imageUrl).toBeUndefined();
    expect(result.results[2]!.thumbnailUrl).toBeUndefined();

    expect(result.results[3]!.url).toBe("https://images.example.org/direct.webp");
    expect(result.results[3]!.imageUrl).toBe("https://images.example.org/direct.webp");
    expect(result.results[3]!.thumbnailUrl).toBeUndefined();
  });
});

describe("voice web fetch SSRF protection and parsing", () => {
  const metadataIp = [169, 254, 169, 254].join(".");
  const rfc1918A = [10, 0, 0, 1].join(".");
  const rfc1918C = [192, 168, 1, 1].join(".");
  const ipv4MappedLoopback = `[::ffff:${[127, 0, 0, 1].join(".")}]`;
  const ipv4MappedMetadata = `[::ffff:${metadataIp}]`;

  const blockedUrls = [
    "http://127.0.0.1/secret",
    "https://192.0.2.1/docs",
    `http://${metadataIp}/latest/meta-data/`,
    `http://${rfc1918A}/admin`,
    `http://${rfc1918C}/router`,
    "http://[::1]/local",
    `http://${ipv4MappedLoopback}/mapped`,
    `http://${ipv4MappedMetadata}/mapped-meta`,
    "https://[2001:db8::1]/v6",
    "http://localhost/health",
    "https://sub.localhost/health",
    "http://searxng/search",
    "http://printer.local/status",
    "http://service.internal/api",
    "http://router.home.arpa/",
    "http://api.default.svc.cluster.local/v1",
    "http://node.cluster.local/v1",
    "https://example.com:8443/non-default-port",
    "http://example.com:8080/non-default-port",
    "https://user:pass@example.com/creds",
    "file:///etc/passwd",
    "ftp://example.com/file.txt",
  ];

  test("rejects every SSRF, IP literal, private suffix, non-default port, and non-http(s) URL", () => {
    for (const bad of blockedUrls) {
      expect(() => assertPublicWebUrl(bad)).toThrow(HttpError);
    }
    expect(assertPublicWebUrl("https://example.com/article").href).toBe("https://example.com/article");
    expect(assertPublicWebUrl("http://example.org:80/news").href).toBe("http://example.org/news");
    expect(assertPublicWebUrl("https://example.net:443/docs").href).toBe("https://example.net/docs");
  });

  test("re-validates every redirect target and rejects redirects to private IPs or cluster hosts", async () => {
    let calls = 0;
    const mockFetch = (async () => {
      calls += 1;
      return new Response(null, {
        status: 302,
        headers: { location: `http://${metadataIp}/latest/meta-data/` },
      });
    }) as unknown as typeof fetch;

    await expect(
      fetchVoiceWebPage({ url: "https://example.com/redirect" }, { fetch: mockFetch, lookup: publicLookup }),
    ).rejects.toThrow(HttpError);
    expect(calls).toBe(1);

    const clusterRedirectFetch = (async () =>
      new Response(null, {
        status: 301,
        headers: { location: "http://searxng.searxng.svc.cluster.local/search" },
      })) as unknown as typeof fetch;

    await expect(
      fetchVoiceWebPage({ url: "https://example.com/to-cluster" }, { fetch: clusterRedirectFetch, lookup: publicLookup }),
    ).rejects.toThrow(HttpError);
  });

  test("follows safe public redirects up to 3 hops and rejects a 4th hop", async () => {
    let hops = 0;
    const okRedirectFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url === "https://example.com/start") {
        hops += 1;
        return new Response(null, { status: 302, headers: { location: "/final" } });
      }
      return new Response("<html><title>Final</title><body><p>Done</p></body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }) as unknown as typeof fetch;

    const ok = await fetchVoiceWebPage(
      { url: "https://example.com/start" },
      { fetch: okRedirectFetch, lookup: publicLookup },
    );
    expect(hops).toBe(1);
    expect(ok.url).toBe("https://example.com/final");
    expect(ok.title).toBe("Final");
    expect(ok.content).toBe("Done");

    const loopFetch = (async () =>
      new Response(null, { status: 302, headers: { location: "https://example.com/loop" } })) as unknown as typeof fetch;
    await expect(
      fetchVoiceWebPage({ url: "https://example.com/loop" }, { fetch: loopFetch, lookup: publicLookup }),
    ).rejects.toThrow(HttpError);
  });

  test("enforces 1 MiB streaming cap and cancels reader on overflow", async () => {
    let cancelled = false;
    let chunksEmitted = 0;
    const chunkSize = 256 * 1024;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksEmitted += 1;
        controller.enqueue(new Uint8Array(chunkSize).fill(65)); // 'A'
      },
      cancel() {
        cancelled = true;
      },
    });

    const mockFetch = (async () =>
      new Response(stream, {
        status: 200,
        headers: { "content-type": "text/plain" },
      })) as unknown as typeof fetch;

    const result = await fetchVoiceWebPage(
      { url: "https://example.com/huge.txt", maxChars: 12000 },
      { fetch: mockFetch, lookup: publicLookup },
    );
    expect(cancelled).toBe(true);
    expect(chunksEmitted).toBeLessThanOrEqual(6);
    expect(result.truncated).toBe(true);
    expect(result.content.length).toBe(12000);
  });

  test("rejects binary content types with 415 and caps/redacts mediaType", async () => {
    const mockFetch = (async () =>
      new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
        status: 200,
        headers: { "content-type": "image/png" },
      })) as unknown as typeof fetch;

    let caught: unknown;
    try {
      await fetchVoiceWebPage({ url: "https://example.com/logo.png" }, { fetch: mockFetch, lookup: publicLookup });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HttpError);
    expect((caught as HttpError).status).toBe(415);

    const secretMediaType = `application/x-${"sk-SYNTHETIC_FIXTURE_TOKEN_9876543210"}-${"a".repeat(120)}`;
    const noisyFetch = (async () =>
      new Response("nope", {
        status: 200,
        headers: { "content-type": secretMediaType },
      })) as unknown as typeof fetch;

    let noisyErr: unknown;
    try {
      await fetchVoiceWebPage({ url: "https://example.com/noisy" }, { fetch: noisyFetch, lookup: publicLookup });
    } catch (err) {
      noisyErr = err;
    }
    expect(noisyErr).toBeInstanceOf(HttpError);
    expect((noisyErr as HttpError).status).toBe(415);
    expect((noisyErr as HttpError).message).not.toContain("SYNTHETIC_FIXTURE_TOKEN");
    expect((noisyErr as HttpError).message.length).toBeLessThanOrEqual("Unsupported content type: ".length + 64);
  });

  test("classifies non-public IPv4, IPv6, and embedded IPv4 addresses accurately", () => {
    const nonPublicIps = [
      [0, 0, 0, 1].join("."),
      [10, 0, 0, 1].join("."),
      [100, 64, 0, 1].join("."),
      [127, 0, 0, 1].join("."),
      [169, 254, 169, 254].join("."),
      [172, 16, 0, 1].join("."),
      [192, 0, 0, 1].join("."),
      [192, 0, 2, 1].join("."),
      [192, 168, 1, 1].join("."),
      [198, 18, 0, 1].join("."),
      [198, 51, 100, 1].join("."),
      [203, 0, 113, 1].join("."),
      [224, 0, 0, 1].join("."),
      [240, 0, 0, 1].join("."),
      "::",
      "::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
      "2001:db8::1",
      `::ffff:${[127, 0, 0, 1].join(".")}`,
      `::ffff:${[169, 254, 169, 254].join(".")}`,
      `64:ff9b::${[10, 0, 0, 1].join(".")}`,
      "2002:0a00:0001::1", // 6to4 embedding class A private
      "2002:7f00:0001::1", // 6to4 embedding loopback
    ];
    for (const ip of nonPublicIps) {
      expect(isPublicIpAddress(ip)).toBe(false);
    }

    expect(isPublicIpAddress(PUBLIC_IPV4)).toBe(true);
    expect(isPublicIpAddress(PUBLIC_IPV6)).toBe(true);
    expect(isPublicIpAddress(`::ffff:${PUBLIC_IPV4}`)).toBe(true);
    expect(isPublicIpAddress(`64:ff9b::${PUBLIC_IPV4}`)).toBe(true);
  });

  test("rejects hostnames that resolve via DNS to a private IP or fail DNS lookup", async () => {
    let fetchCalled = false;
    const mockFetch = (async () => {
      fetchCalled = true;
      return new Response("secret", { status: 200, headers: { "content-type": "text/plain" } });
    }) as unknown as typeof fetch;

    let privateErr: unknown;
    try {
      await fetchVoiceWebPage(
        { url: "https://example.com/private-dns" },
        {
          fetch: mockFetch,
          lookup: async () => [
            { address: PUBLIC_IPV4, family: 4 },
            { address: rfc1918A, family: 4 },
          ],
        },
      );
    } catch (err) {
      privateErr = err;
    }
    expect(fetchCalled).toBe(false);
    expect(privateErr).toBeInstanceOf(HttpError);
    expect((privateErr as HttpError).status).toBe(400);

    let failedDnsErr: unknown;
    try {
      await fetchVoiceWebPage(
        { url: "https://example.com/unresolvable" },
        {
          fetch: mockFetch,
          lookup: async () => {
            throw new Error("ENOTFOUND");
          },
        },
      );
    } catch (err) {
      failedDnsErr = err;
    }
    expect(fetchCalled).toBe(false);
    expect(failedDnsErr).toBeInstanceOf(HttpError);
    expect((failedDnsErr as HttpError).status).toBe(400);
  });

  test("rejects redirect targets that resolve via DNS to a private IP", async () => {
    const fetchedUrls: string[] = [];
    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      fetchedUrls.push(url);
      return new Response(null, {
        status: 302,
        headers: { location: "https://rebind.example.org/internal" },
      });
    }) as unknown as typeof fetch;

    const lookup: VoiceWebLookup = async (hostname) => {
      if (hostname === "rebind.example.org") {
        return [{ address: metadataIp, family: 4 }];
      }
      return [{ address: PUBLIC_IPV4, family: 4 }];
    };

    let caught: unknown;
    try {
      await fetchVoiceWebPage(
        { url: "https://example.com/start" },
        { fetch: mockFetch, lookup },
      );
    } catch (err) {
      caught = err;
    }
    expect(fetchedUrls).toEqual(["https://example.com/start"]);
    expect(caught).toBeInstanceOf(HttpError);
    expect((caught as HttpError).status).toBe(400);
  });

  test("returns clean 504 and cancels stream when body read times out", async () => {
    let cancelled = false;
    const stalledStream = new ReadableStream<Uint8Array>({
      pull() {
        // Intentionally never resolves so timeout triggers during body read
        return new Promise<void>(() => {});
      },
      cancel() {
        cancelled = true;
      },
    });

    const mockFetch = (async () =>
      new Response(stalledStream, {
        status: 200,
        headers: { "content-type": "text/plain" },
      })) as unknown as typeof fetch;

    let caught: unknown;
    try {
      await fetchVoiceWebPage(
        { url: "https://example.com/slow" },
        { fetch: mockFetch, lookup: publicLookup, fetchTimeoutMs: 30 },
      );
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(HttpError);
    expect((caught as HttpError).status).toBe(504);
    expect(cancelled).toBe(true);
  });

  test("preserves normal words like skincare-routine while redacting real key shapes and truncated PEM blocks", () => {
    const prose = "Daily skincare-routine and skill-building guide with Basic understanding and aisle-seat-reservation.";
    expect(redactVoiceWebText(prose)).toBe(prose);

    const pemHeader = ["-----BEGIN ", "RSA ", "PRIVATE KEY-----"].join("");
    const sensitive = [
      "sk-SYNTHETIC_FIXTURE_TOKEN_9876543210",
      "ais_SYNTHETIC_FIXTURE_KEY_123456",
      "gho_SYNTHETIC_FIXTURE_OAUTH_1234",
      "AIzaSYNTHETIC_FIXTURE_GOOGLE_KEY_123",
      "github_pat_SYNTHETIC_FIXTURE_PAT_12345",
      "AKIA_SYNTHETIC_FIXTURE_AWS_KEY",
      "Authorization: Basic SYNTHETIC_FIXTURE_BASIC",
      "Basic dXNlcjpwYXNzSYNTHETIC_FIXTURE==",
      `${pemHeader}\nMIIE_SYNTHETIC_FIXTURE_TRUNCATED_KEY`,
    ].join(" ");

    const redacted = redactVoiceWebText(sensitive);
    expect(redacted).not.toContain("SYNTHETIC_FIXTURE");
    expect(redacted).not.toContain("dXNlcjpwYXNz");
    expect(redacted).not.toContain(pemHeader);
  });

  test("extracts clean readable text from HTML stripping script/style/noscript/svg/comments", () => {
    const html = `
      <!doctype html>
      <html>
        <head>
          <title>  Daily &amp; Tech Brief  </title>
          <style>body { color: red; }</style>
          <script>window.__SECRET = "ignore me";</script>
        </head>
        <body>
          <!-- hidden comment -->
          <svg><path d="M0 0h10v10z" /><text>svg noise</text></svg>
          <noscript>Enable JS</noscript>
          <article>
            <h1>New Release Announced</h1>
            <p>First paragraph with &ldquo;quotes&rdquo; and &nbsp; spaces.</p>
            <p>Second paragraph.</p>
          </article>
        </body>
      </html>
    `;
    const extracted = extractTextFromHtml(html);
    expect(extracted.title).toBe("Daily & Tech Brief");
    expect(extracted.content).toContain("New Release Announced");
    expect(extracted.content).toContain('First paragraph with "quotes" and spaces.');
    expect(extracted.content).toContain("Second paragraph.");
    expect(extracted.content).not.toContain("color: red");
    expect(extracted.content).not.toContain("ignore me");
    expect(extracted.content).not.toContain("hidden comment");
    expect(extracted.content).not.toContain("svg noise");
    expect(extracted.content).not.toContain("Enable JS");
  });
});

describe("voice web HTTP routes and consoleGuard", () => {
  test("POST /api/voice/web/search and /api/voice/web/fetch require X-AIS-Console: 1 and work end-to-end", async () => {
    const token = "SYNTHETIC_FIXTURE-console-token-32chars";
    const mockFetch = (async (input: string | URL) => {
      const url = String(input);
      if (url.startsWith("http://127.0.0.1:8080/search")) {
        return Response.json({
          results: [{ title: "Example News", url: "https://example.com/news", content: "Summary text" }],
        });
      }
      if (url === "https://example.com/news") {
        return new Response("<html><title>Example News</title><body><p>Full article body.</p></body></html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch;

    const app = createApp({
      token,
      port: 47129,
      startedAt: Date.now(),
      env: { AIS_VOICE_SEARCH_URL: "http://127.0.0.1:8080/search" },
      voice: { fetch: mockFetch, web: { lookup: publicLookup } },
    });

    const baseHeaders = {
      host: "127.0.0.1:47129",
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    };

    // Missing X-AIS-Console: 1 must be blocked by consoleGuard
    const missingGuardSearch = await app.request("/api/voice/web/search", {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ query: "news" }),
    });
    expect(missingGuardSearch.status).toBe(403);

    const missingGuardFetch = await app.request("/api/voice/web/fetch", {
      method: "POST",
      headers: baseHeaders,
      body: JSON.stringify({ url: "https://example.com/news" }),
    });
    expect(missingGuardFetch.status).toBe(403);

    // With X-AIS-Console: 1 both succeed
    const okSearch = await app.request("/api/voice/web/search", {
      method: "POST",
      headers: { ...baseHeaders, "X-AIS-Console": "1" },
      body: JSON.stringify({ query: "news", categories: "news" }),
    });
    expect(okSearch.status).toBe(200);
    const searchJson = (await okSearch.json()) as { query: string; results: Array<{ title: string; url: string }> };
    expect(searchJson.results).toHaveLength(1);
    expect(searchJson.results[0]!.url).toBe("https://example.com/news");

    const okFetch = await app.request("/api/voice/web/fetch", {
      method: "POST",
      headers: { ...baseHeaders, "X-AIS-Console": "1" },
      body: JSON.stringify({ url: "https://example.com/news" }),
    });
    expect(okFetch.status).toBe(200);
    const fetchJson = (await okFetch.json()) as { title: string; content: string };
    expect(fetchJson.title).toBe("Example News");
    expect(fetchJson.content).toBe("Full article body.");
  });

  test("registerVoiceRoutes mounts both web endpoints cleanly on a standalone Hono app", async () => {
    const app = new Hono();
    app.onError((err, c) =>
      err instanceof HttpError ? c.json({ error: err.message }, err.status as 400) : c.json({ error: "err" }, 500),
    );
    registerVoiceRoutes(app, {
      ha: true,
      fetch: (async () =>
        Response.json({
          results: [{ title: "Test", url: "https://example.com/a", content: "Hello" }],
        })) as unknown as typeof fetch,
    });

    const res = await app.request("/api/voice/web/search", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "test" }),
    });
    expect(res.status).toBe(200);
  });
});
