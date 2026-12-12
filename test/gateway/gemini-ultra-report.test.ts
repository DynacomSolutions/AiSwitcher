import { describe, expect, test } from "bun:test";
import { createAdminApp } from "../../src/gateway/admin.ts";
import { GEMINI_ULTRA_QUOTA_UNKNOWN } from "../../src/gateway/gemini-quota.ts";
import { geminiUltraReports, openClawUltraReport } from "../../src/gateway/gemini-ultra-report.ts";
import type { HomeFileRow, HomeStoreClient } from "../../src/gateway/home-store.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { mapGatewayLimits } from "../../src/identities/gateway-limits-reader.ts";
import { formatLimitsReport } from "../../src/cli/limits/report.ts";
import { runGeminiUltraCommand } from "../../src/cli/gateway/gemini-ultra.ts";

const NOW = Date.parse("2026-12-12T12:00:00.000Z");
const RESET = NOW + 3600_000;
const SUBJECT = "SYNTHETIC_FIXTURE_subject_a";
const ADMIN = "SYNTHETIC_FIXTURE_admin";
const payload = (subject = SUBJECT, capturedAt = NOW, usedPercent: unknown = 26.5) => ({
  unrelated: "SYNTHETIC_FIXTURE_never_forward",
  usage: {
    updatedAt: capturedAt,
    providers: [
      { provider: "other", authProfileId: "SYNTHETIC_FIXTURE_other", windows: [] },
      {
        provider: "google", authProfileId: `google:${subject}`,
        windows: [{ label: "Monthly allowance", usedPercent, resetAt: RESET }],
        summary: "Share of usage so far: gemini-4-neon 90.9%, gemini-3.5-flash-lite 9.1%.",
      },
    ],
  },
});

function fixture() {
  const rows = new Map<string, HomeFileRow>();
  const home: Pick<HomeStoreClient, "get" | "put"> = {
    async get(paths) { return paths.flatMap((path) => rows.get(path) ?? []); },
    async put(path, content, { account, kind, expectedVersion }) {
      const previous = rows.get(path);
      if ((previous?.version ?? null) !== expectedVersion) return { ok: false };
      const version = (previous?.version ?? 0) + 1;
      rows.set(path, { path, content, account, kind, version, sha256: "" });
      return { ok: true, version };
    },
  };
  const signIn = (identity: string, sub: string, route = "google-ai-plan") => {
    const account = `gemini/${identity}`;
    const path = `.ais/gateway-members/${account}/antigravity.json`;
    const grant = {
      accessToken: "SYNTHETIC_FIXTURE_access", refreshToken: "SYNTHETIC_FIXTURE_refresh",
      expiresAt: RESET, route, sub, projectId: "SYNTHETIC_FIXTURE_project",
      dpopKey: { kty: "EC", crv: "P-256", x: "SYNTHETIC_FIXTURE_x", y: "SYNTHETIC_FIXTURE_y", d: "SYNTHETIC_FIXTURE_d" },
    };
    rows.set(path, { path, content: Buffer.from(JSON.stringify(grant)), kind: "login", account, version: 1, sha256: "" });
  };
  signIn("ultra-a", SUBJECT);
  signIn("ultra-b", "SYNTHETIC_FIXTURE_subject_b");
  signIn("antigravity", SUBJECT, "antigravity");
  let now = NOW;
  const reports = geminiUltraReports(home);
  const app = createAdminApp({
    store: new MemoryGatewayStore(),
    adminToken: ADMIN,
    now: () => new Date(now),
    geminiUltraReports: reports,
    identityState: async (_provider, name) => name === "retired" ? "retired" : "ok",
    poolMembers: async (provider) => provider === "gemini" ? ["ultra-a", "ultra-b", "antigravity"] : [],
    usageFor: async (_provider, identity) => identity === "antigravity"
      ? { status: "live", capturedAt: new Date(now).toISOString(), windows: [{ label: "five-hour", utilization: 20 }] }
      : { status: "unavailable", capturedAt: new Date(now).toISOString(), windows: [], quotaUnknown: true, error: GEMINI_ULTRA_QUOTA_UNKNOWN },
  });
  const put = (identity: string, body: unknown, auth = ADMIN) => app.request(`http://admin.test/limits/gemini/${identity}/ultra-report`, {
    method: "PUT", headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const list = async () => {
    const resp = await app.request("http://admin.test/limits?provider=gemini", { headers: { authorization: `Bearer ${ADMIN}` } });
    const raw = await resp.json();
    return { raw, mapped: mapGatewayLimits(raw) };
  };
  return { app, put, list, rows, signIn, setNow: (value: number) => { now = value; } };
}

describe("OpenClaw Google AI Ultra report", () => {
  test("extracts only allowance data and keeps model shares distinct from the allowance", () => {
    expect(openClawUltraReport(payload())).toEqual({
      profileId: `google:${SUBJECT}`,
      usage: {
        capturedAt: NOW, remainingPercent: 73.5, resetAt: RESET,
        modelShares: [{ model: "gemini-4-neon", percent: 90.9 }, { model: "gemini-3.5-flash-lite", percent: 9.1 }],
      },
    });
    for (const usedPercent of [undefined, null, "0", -1, 101]) {
      expect(openClawUltraReport(payload(SUBJECT, NOW, usedPercent ?? null))).toBeUndefined();
    }
    const missing = payload();
    missing.usage.providers[1]!.windows = [];
    expect(openClawUltraReport(missing)).toBeUndefined();
    expect(openClawUltraReport(payload(SUBJECT, NOW, 100))?.usage.remainingPercent).toBe(0);
    expect(openClawUltraReport(payload(SUBJECT, NOW, 0))?.usage.remainingPercent).toBe(100);
  });

  test("authorises import, binds it to a Google subject and expires it at reset", async () => {
    const { put, list, rows, setNow } = fixture();
    const report = openClawUltraReport(payload())!;
    expect((await put("ultra-a", report, "SYNTHETIC_FIXTURE_other_admin")).status).toBe(401);
    expect((await put("ultra-b", report)).status).toBe(409);
    expect((await put("retired", report)).status).toBe(404);
    expect((await put("antigravity", report)).status).toBe(409);
    expect((await put("ultra-a", report)).status).toBe(200);
    expect(await (await put("ultra-a", report)).json()).toEqual({ status: "older" });
    const { raw, mapped } = await list();
    expect(JSON.stringify(raw)).not.toContain(SUBJECT);
    expect(rows.get(".ais/console/gemini-ultra/ultra-a.json")?.content.toString()).not.toContain(SUBJECT);
    const a = mapped.find((row) => row.identity.name === "ultra-a");
    expect(a).toMatchObject({ status: "cached", geminiUltra: report.usage, ledger: { status: "no-activity" }, windows: [{ category: "month", usedPercent: 26.5, resetsAtMs: RESET }] });
    expect(a?.quotaUnknown).toBeUndefined();
    for (const compact of [false, true]) {
      const printed = formatLimitsReport([a!], new Date(NOW), undefined, { compact });
      expect(printed).toContain("73.5% remaining");
      expect(printed).toContain("gemini-4-neon 90.9%");
    }
    expect(mapped.find((row) => row.identity.name === "ultra-b")).toMatchObject({ quotaUnknown: true, windows: [] });
    setNow(RESET);
    expect((await list()).mapped.find((row) => row.identity.name === "ultra-a")).toMatchObject({ quotaUnknown: true, windows: [] });
    expect((await put("ultra-a", report)).status).toBe(400);
  });

  test("rejects old uploads, keeps the latest concurrent report, and invalidates it on account change", async () => {
    const { put, list, signIn, setNow } = fixture();
    const older = openClawUltraReport(payload(SUBJECT, NOW - 1000, 10))!;
    const newer = openClawUltraReport(payload(SUBJECT, NOW, 20))!;
    await Promise.all([put("ultra-a", older), put("ultra-a", newer)]);
    expect((await list()).mapped.find((row) => row.identity.name === "ultra-a")?.geminiUltra).toEqual(newer.usage);
    signIn("ultra-a", "SYNTHETIC_FIXTURE_subject_b");
    expect((await list()).mapped.find((row) => row.identity.name === "ultra-a")?.geminiUltra).toBeUndefined();
    const noReset = { ...newer, profileId: "google:SYNTHETIC_FIXTURE_subject_b", usage: { ...newer.usage, resetAt: undefined, modelShares: undefined } };
    expect((await put("ultra-a", noReset)).status).toBe(200);
    setNow(NOW + 24 * 3600_000);
    expect((await list()).mapped.find((row) => row.identity.name === "ultra-a")?.geminiUltra).toBeUndefined();
    expect((await put("ultra-a", noReset)).status).toBe(400);
  });

  test("CLI sends only the scoped report to the authenticated gateway", async () => {
    const { app, list } = fixture();
    const oldUrl = process.env.AIS_GATEWAY_ADMIN_URL;
    const oldToken = process.env.AIS_GATEWAY_ADMIN_TOKEN;
    process.env.AIS_GATEWAY_ADMIN_URL = "http://admin.test";
    process.env.AIS_GATEWAY_ADMIN_TOKEN = ADMIN;
    try {
      const out: string[] = [];
      await runGeminiUltraCommand(["import"], { identity: "ultra-a" }, {
        secretsPath: "SYNTHETIC_FIXTURE_no_such_config",
        fetch: (async (url, init) => {
          expect(String(init?.body)).not.toContain("SYNTHETIC_FIXTURE_never_forward");
          return app.request(String(url), init);
        }) as typeof fetch,
        kubectl: () => { throw new Error("Unexpected Kubernetes call"); },
        now: () => NOW,
        out: (line) => out.push(line),
      }, new Blob([JSON.stringify(payload())]).stream());
      expect(out).toEqual(["Imported the Google AI Ultra allowance."]);
      expect((await list()).mapped.find((row) => row.identity.name === "ultra-a")?.geminiUltra?.remainingPercent).toBe(73.5);
    } finally {
      if (oldUrl === undefined) delete process.env.AIS_GATEWAY_ADMIN_URL;
      else process.env.AIS_GATEWAY_ADMIN_URL = oldUrl;
      if (oldToken === undefined) delete process.env.AIS_GATEWAY_ADMIN_TOKEN;
      else process.env.AIS_GATEWAY_ADMIN_TOKEN = oldToken;
    }
  });
});
