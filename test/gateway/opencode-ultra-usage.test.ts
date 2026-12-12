import { test, expect } from "bun:test";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { HomeFileRow } from "../../src/gateway/home-store.ts";
import { MemoryRefreshBackend } from "../../src/gateway/refresh-guard.ts";
import { startGateway } from "../../src/gateway/serve.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { MemoryUsageReadings } from "../../src/gateway/usage-readings.ts";
import { loadGatewayLimits } from "../../src/identities/gateway-limits-reader.ts";
import { refreshFingerprints } from "../../src/gateway/home-mirror.ts";
import type { GeminiGrant } from "../../src/identities/gemini-grant.ts";

const ADMIN = "admin-SYNTHETIC_FIXTURE-ultra-usage-test";
const A = "synthetic-ultra-a";
const B = "synthetic-ultra-b";

/** Executed as a child in the empty OpenCode profile. Only loopback fixture requests are served. */
async function openCodeContract() {
  const fs = await import("node:fs/promises");
  const { join } = await import("node:path");
  const state = join(process.env.XDG_STATE_HOME!, "opencode");
  const home = process.cwd();
  const { randomBytes } = await import("node:crypto");
  const password = randomBytes(32).toString("base64url");
  const expected = ["serve", "--service", "--hostname", "127.0.0.1", "--port", "0"];
  if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(expected) ||
    process.env.HOME !== home || process.env.OPENCODE_DB !== ":memory:" ||
    process.env.OPENCODE_CONFIG_PROJECT_DISABLE !== "1" || process.env.OPENCODE_DISABLE_CLAUDE_CODE !== "1" ||
    process.env.AIS_OPEN_CODE_TEST_ENV !== undefined) process.exit(2);

  let record: Record<string, unknown> | undefined;
  let wrongSubject = false;
  let starting = true;
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.headers.get("authorization") !== "Basic " + Buffer.from("opencode:" + password).toString("base64")) {
        return new Response(null, { status: 401 });
      }
      const url = new URL(req.url);
      if (url.pathname === "/api/credential" && req.method === "POST") {
        if (record) return new Response(null, { status: 409 });
        const input = await req.json() as { integrationID: string; value: { methodID: string; access: string; refresh: string; metadata: { sub: string } } };
        if (input.integrationID !== "google-ai-plan" || input.value.methodID !== "google" || input.value.refresh !== "" ||
          Object.keys(input.value.metadata).join(",") !== "sub" ||
          input.value.access !== input.value.metadata.sub.replace("subject", "access")) return new Response(null, { status: 400 });
        record = { ...input, active: true };
        return Response.json({ data: record });
      }
      if (url.pathname === "/api/credential") {
        if (starting) {
          starting = false;
          return Response.json({ code: "service_starting" }, { status: 503, headers: { "retry-after": "1" } });
        }
        return Response.json({ data: record ? [wrongSubject ? { ...record, active: false } : record] : [] });
      }
      if (url.pathname === "/api/experimental/usage/limits" && record && url.searchParams.get("location[directory]") === home) {
        const { mode, resetAt } = await Bun.file(join(import.meta.dir, "control.json")).json();
        await fs.appendFile(join(import.meta.dir, "reads"), "usage\n");
        wrongSubject = mode === "wrong-account";
        const value = record.value as { access: string };
        return Response.json({
          location: { directory: mode === "wrong-location" ? "/" : home },
          data: { google: mode === "unavailable" ? { status: "unavailable" } : {
            status: "available", remainingPercent: value.access.endsWith("-a") ? 0 : 85,
            resetsAt: resetAt, models: [{ modelID: "gemini-example", percent: 100 }],
          } },
        });
      }
      return new Response(null, { status: 404 });
    },
  });
  await fs.mkdir(state, { recursive: true });
  const path = join(state, "service.json");
  await fs.writeFile(path + ".tmp", JSON.stringify({ pid: process.pid, url: server.url, password }), { mode: 0o600 });
  await fs.rename(path + ".tmp", path);
}

test("gateway account refresh reads the isolated OpenCode API and discards mismatched observations", async () => {
  const scratch = await mkdtemp(join(process.env.AIS_TEST_SCRATCH ?? tmpdir(), "ais-ultra-"));
  const runtime = join(scratch, "profiles");
  const binary = join(scratch, "opencode-fixture");
  const startedAt = Date.now();
  let now = startedAt;
  const resetAt = now + 300_000;
  const readings = new MemoryUsageReadings(() => now);
  const grant = (sub: string, opts?: Partial<GeminiGrant>): GeminiGrant => ({
    route: "google-ai-plan",
    accessToken: sub.replace("subject", "access"),
    refreshToken: "refresh-SYNTHETIC_FIXTURE-" + sub,
    expiresAt: startedAt + 3_600_000,
    mintedAt: startedAt,
    dpopKey: { kty: "EC", crv: "P-256", x: "x-SYNTHETIC_FIXTURE", y: "y-SYNTHETIC_FIXTURE", d: "d-SYNTHETIC_FIXTURE" },
    sub,
    ...opts,
  });
  const control = (mode: string) => writeFile(join(scratch, "control.json"), JSON.stringify({ mode, resetAt }));
  const rows = new Map<string, HomeFileRow>();
  const registry = ".ais/gemini/identities.json";
  rows.set(registry, {
    path: registry, account: null, kind: "derived", sha256: "", version: 1,
    content: Buffer.from(JSON.stringify({ version: 1, identities: [A, B].map((name) => ({ name, label: name, configDir: "/synthetic/" + name })) })),
  });
  const storeGrant = (identity: string, value: GeminiGrant) => {
    const path = ".ais/gateway-members/gemini/" + identity + "/antigravity.json";
    rows.set(path, { path, account: "gemini/" + identity, kind: "login", content: Buffer.from(JSON.stringify(value)), sha256: "", version: 1 });
    return path;
  };
  let g: Awaited<ReturnType<typeof startGateway>> | undefined;
  try {
    await mkdir(runtime);
    await writeFile(binary, "#!" + process.execPath + "\nawait (" + openCodeContract.toString() + ")();\n", { mode: 0o700 });
    await control("ok");
    const pathA = storeGrant(A, grant("subject-SYNTHETIC_FIXTURE-a"));
    storeGrant(B, grant("subject-SYNTHETIC_FIXTURE-b"));
    const original = rows.get(pathA);
    let directRequests = 0;
    const refuseFetch = (() => { directRequests++; return Promise.reject(new Error("unexpected network")); }) as unknown as typeof fetch;
    g = await startGateway({ port: 0, adminPort: 0, databaseUrl: "postgres://unused", adminToken: ADMIN }, {
      host: "127.0.0.1", noHeartbeat: true,
      migrate: async () => {},
      openStore: () => new MemoryGatewayStore(),
      refreshBackend: new MemoryRefreshBackend(),
      usageReadings: readings,
      fetch: refuseFetch,
      now: () => new Date(now),
      creds: { get: async () => { throw new Error("Usage must read the AIS store"); }, refreshAfter401: async () => { throw new Error("Usage must not refresh"); } },
      canonical: async (_p, name) => name,
      poolMembers: async (p) => p === "gemini" ? [A, B] : [],
      ultraUsage: { binary, root: runtime, store: { get: async (paths) => paths.flatMap((path) => rows.get(path) ?? []) } },
      drain: { settleQuietMs: 5, settleMaxMs: 30 },
    });
    const base = "http://127.0.0.1:" + g.adminPort;
    const read = async (identity: string, fresh = false) => {
      const query = new URLSearchParams({ provider: "gemini", identity, ...(fresh ? { fresh: "1" } : {}) });
      const res = await fetch(base + "/limits?" + query, { headers: { authorization: "Bearer " + ADMIN } });
      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).not.toContain("SYNTHETIC_FIXTURE");
      expect(body).not.toContain("geminiUltraBinding");
      return JSON.parse(body).limits[0];
    };

    const first = await read(A);
    expect(first).toMatchObject({ identity: A, status: "live", windows: [], geminiUltra: { remainingPercent: 0, resetAt, modelShares: [{ model: "gemini-example", percent: 100 }] } });
    expect(await read(B, true)).toMatchObject({ identity: B, geminiUltra: { remainingPercent: 85 } });
    const view = await loadGatewayLimits({ admin: { url: base, token: ADMIN }, provider: "gemini" });
    expect(view.rows.find((row) => row.identity.name === A)).toMatchObject({
      gatewayManaged: true, windows: [{ category: "month", usedPercent: 100 }], geminiUltra: { remainingPercent: 0, resetAt },
    });

    for (const mode of ["wrong-account", "wrong-location", "unavailable"]) {
      await control(mode);
      now += 16_000;
      expect(await read(A, true)).toMatchObject({ status: "unavailable", quotaUnknown: true, windows: [] });
      expect((await read(A)).geminiUltra).toBeUndefined();
    }
    expect(rows.get(pathA)).toBe(original);

    await control("ok");
    now += 16_000;
    expect(await read(A, true)).toMatchObject({ geminiUltra: { remainingPercent: 0 } });
    storeGrant(A, grant("subject-SYNTHETIC_FIXTURE-replaced", { mintedAt: now, sub: undefined }));
    expect((await read(A)).geminiUltra).toBeUndefined();
    now += 16_000;
    expect(await read(A, true)).toMatchObject({ quotaUnknown: true, windows: [] });
    // The ordinary Limits poll waits for a new observation after the shared reading expires.
    expect(await read(B)).toMatchObject({ status: "live", geminiUltra: { remainingPercent: 85, capturedAt: now } });
    storeGrant(A, grant("subject-SYNTHETIC_FIXTURE-a"));
    now += 16_000;
    expect(await read(A, true)).toMatchObject({ geminiUltra: { remainingPercent: 0 } });
    const replaced = ".ais/gateway-members/gemini/" + A + "/login-replaced.json";
    rows.set(replaced, {
      path: replaced, account: "gemini/" + A, kind: "marker", sha256: "", version: 1,
      content: Buffer.from(JSON.stringify({ fingerprints: refreshFingerprints(original!.content.toString("utf8")) })),
    });
    expect(await read(A)).toMatchObject({ quotaUnknown: true, windows: [] });
    expect((await read(A, true)).geminiUltra).toBeUndefined();
    await g.stop();
    expect(await readdir(runtime)).toEqual([]);
    expect(directRequests).toBe(0);
  } finally {
    await g?.stop();
    await rm(scratch, { recursive: true, force: true });
  }
}, 20_000);
