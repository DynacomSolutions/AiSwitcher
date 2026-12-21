import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../src/server/app.ts";

const dist = mkdtempSync(join(tmpdir(), "ais-static-pwa-"));
mkdirSync(join(dist, "assets"));
writeFileSync(join(dist, "index.html"), "<!doctype html><title>AIS Console</title>");
writeFileSync(join(dist, "assets", "index-abc123.js"), "console.log(1)");
writeFileSync(join(dist, "manifest.webmanifest"), "{}");
writeFileSync(join(dist, "sw.js"), "// sw");
writeFileSync(join(dist, "icon-192.png"), "png");
afterAll(() => rmSync(dist, { recursive: true, force: true }));

const app = createApp({ token: "t", port: 47129, startedAt: Date.now(), distDir: dist });

describe("static WebUI for the PWA", () => {
  test("hashed bundle under /assets/ stays immutable", async () => {
    const res = await app.request("/assets/index-abc123.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
  });

  test("manifest has its MIME type and revalidates", async () => {
    const res = await app.request("/manifest.webmanifest");
    expect(res.headers.get("content-type")).toBe("application/manifest+json");
    expect(res.headers.get("cache-control")).toBe("no-cache");
  });

  test("service worker and icons revalidate so new releases reach installs", async () => {
    for (const path of ["/sw.js", "/icon-192.png", "/"]) {
      expect((await app.request(path)).headers.get("cache-control")).toBe("no-cache");
    }
  });

  test("PWA files are served without the API token", async () => {
    expect((await app.request("/manifest.webmanifest")).status).toBe(200);
    expect((await app.request("/sw.js")).status).toBe(200);
  });

  test("HTTPS and x-forwarded-proto requests send HSTS and CSP without insecure connect sources", async () => {
    const cases = [
      new Request("https://example.com/"),
      new Request("https://example.com/voice"),
      new Request("http://127.0.0.1:47129/", { headers: { "x-forwarded-proto": "https" } }),
      new Request("http://127.0.0.1:47129/api/health", { headers: { "x-forwarded-proto": "https, http" } }),
    ];
    for (const req of cases) {
      const res = await app.request(req);
      expect(res.status).toBe(200);
      expect(res.headers.get("strict-transport-security")).toBe("max-age=31536000; includeSubDomains");
      const csp = res.headers.get("content-security-policy");
      expect(csp).not.toBeNull();
      const directives = (csp ?? "").split(";").map((part) => part.trim());
      expect(directives).toContain("upgrade-insecure-requests");
      const connectSrc = directives.find((part) => part.startsWith("connect-src "));
      expect(connectSrc).toBeDefined();
      const tokens = connectSrc!.split(/\s+/).slice(1);
      expect(tokens).toContain("'self'");
      expect(tokens).toContain("https:");
      expect(tokens).toContain("wss:");
      expect(tokens).not.toContain("http:");
      expect(tokens).not.toContain("ws:");
    }
  });

  test("loopback HTTP requests skip HSTS and CSP upgrade headers", async () => {
    const cases = [
      new Request("http://127.0.0.1:47129/"),
      new Request("http://localhost:47129/"),
      new Request("http://127.0.0.1:47129/", { headers: { "x-forwarded-proto": "http" } }),
    ];
    for (const req of cases) {
      const res = await app.request(req);
      expect(res.status).toBe(200);
      expect(res.headers.get("strict-transport-security")).toBeNull();
      expect(res.headers.get("content-security-policy")).toBeNull();
    }
  });
});

describe("apps/web PWA files", () => {
  const web = join(import.meta.dir, "..", "..", "apps", "web");
  const publicDir = join(web, "public");
  const publicApp = createApp({
    token: "t",
    port: 47129,
    startedAt: Date.now(),
    distDir: publicDir,
    requireBearerToken: true,
  });
  const manifest = JSON.parse(readFileSync(join(publicDir, "manifest.webmanifest"), "utf8")) as {
    id: string;
    start_url: string;
    scope: string;
    display: string;
    icons: { src: string; sizes: string; purpose: string }[];
  };

  test("manifest meets browser install criteria", () => {
    expect(manifest.id).toBe("/");
    expect(manifest.start_url).toBe("/");
    expect(manifest.scope).toBe("/");
    expect(manifest.display).toBe("standalone");
    const sizes = manifest.icons.filter((icon) => icon.purpose === "any").map((icon) => icon.sizes);
    expect(sizes).toContain("192x192");
    expect(sizes).toContain("512x512");
    expect(manifest.icons.some((icon) => icon.purpose === "maskable")).toBe(true);
    expect(manifest.icons.some((icon) => icon.purpose === "monochrome")).toBe(true);
  });

  test("all public PWA assets return 200 OK without auth", async () => {
    for (const path of [
      "/manifest.webmanifest",
      "/sw.js",
      "/badge-96.png",
      "/icon-192.png",
      "/icon-512.png",
      "/icon-maskable-512.png",
      "/icon.svg",
    ]) {
      const res = await publicApp.request(path);
      expect(res.status).toBe(200);
    }
  });

  test("every manifest icon exists", () => {
    for (const icon of manifest.icons) expect(existsSync(join(web, "public", icon.src))).toBe(true);
  });

  test("index.html links the manifest", () => {
    expect(readFileSync(join(web, "index.html"), "utf8")).toContain('<link rel="manifest" href="/manifest.webmanifest" />');
  });

  test("the notification badge exists and is a transparent silhouette (Android draws only its alpha)", () => {
    const sw = readFileSync(join(web, "public", "sw.js"), "utf8");
    const badge = /badge: "\/([^"]+)"/.exec(sw)?.[1];
    expect(badge).toBeDefined();
    expect(manifest.icons.some((icon) => icon.purpose === "monochrome" && icon.src === `/${badge}`)).toBe(true);
    const png = readFileSync(join(web, "public", badge!));
    // PNG IHDR colour type 6 = RGBA; the opaque app icon would render as a solid square/circle.
    expect(png.readUInt8(25)).toBe(6);
    expect(badge).not.toBe("icon-192.png");
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    expect(width).toBeGreaterThan(0);
    expect(height).toBeGreaterThan(0);
  });

  test("service worker never caches or touches API requests", () => {
    const sw = readFileSync(join(web, "public", "sw.js"), "utf8");
    expect(sw).not.toMatch(/caches\.|cache\.put/);
    expect(sw).toContain('event.request.mode !== "navigate"');
  });
});
