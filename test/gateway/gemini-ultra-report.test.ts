import { describe, expect, test } from "bun:test";
import { runGatewayCommand } from "../../src/cli/gateway/dispatch.ts";
import { createAdminApp, type AdminLimitRow } from "../../src/gateway/admin.ts";
import { GEMINI_ULTRA_QUOTA_UNKNOWN } from "../../src/gateway/gemini-quota.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";
import { createGeminiUltraLimits, hostOmpUltraLimits } from "../../src/gateway/gemini-ultra-omp.ts";
import { OTHER_SUBJECT, ULTRA_NOW, ULTRA_SUBJECT, ompLimitsFixture, ompPayload, ompReport } from "./helpers/gemini-ultra-omp.ts";

const NOW = new Date("2026-12-12T12:00:00.000Z");
const ADMIN = "SYNTHETIC_FIXTURE_admin";
const identity = "sample-ultra";
const subject = "SYNTHETIC_FIXTURE_subject_a";
const otherSubject = "SYNTHETIC_FIXTURE_subject_b";
const usage = { capturedAt: NOW.getTime(), remainingPercent: 73.5 };
const headers = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };

async function onlyRow(response: Response): Promise<AdminLimitRow> {
  const { limits } = await response.json() as { limits: AdminLimitRow[] };
  expect(limits).toHaveLength(1);
  return limits[0]!;
}

function fixture() {
  const app = createAdminApp({
    store: new MemoryGatewayStore(),
    adminToken: ADMIN,
    now: () => NOW,
    identityState: async () => "ok",
    poolMembers: async (provider) => provider === "gemini" ? [identity] : [],
    usageFor: async () => ({ status: "unavailable", capturedAt: NOW.toISOString(), windows: [], quotaUnknown: true, error: GEMINI_ULTRA_QUOTA_UNKNOWN }),
  });
  const put = (body: unknown) => app.request(`http://admin.test/limits/gemini/${identity}/ultra-report`, {
    method: "PUT", headers, body: JSON.stringify(body),
  });
  const limits = () => app.request("http://admin.test/limits?provider=gemini", { headers });
  return { put, limits };
}

describe("Google AI Ultra allowance without a verified source", () => {
  const cases: { name: string; body: unknown }[] = [
    { name: "matching profile label alone", body: { profileId: `google:${subject}`, usage } },
    { name: "custom profile label", body: { profileId: "google:custom", usage } },
    { name: "same profile label for a different account", body: { profileId: `google:${subject}`, subject: otherSubject, usage } },
    { name: "cross-account report", body: { profileId: `google:${otherSubject}`, usage } },
    { name: "missing account binding", body: { usage } },
    { name: "missing allowance", body: { profileId: `google:${subject}` } },
    { name: "caller-supplied subject", body: { subject, usage } },
  ];

  for (const { name, body } of cases) {
    test(`rejects ${name} and leaves quota unknown`, async () => {
      const { put, limits } = fixture();
      expect((await put(body)).status).toBe(404);
      const response = await limits();
      expect(response.status).toBe(200);
      const { limits: rows } = await response.json() as { limits: AdminLimitRow[] };
      const row = rows.find((entry) => entry.identity === identity);
      expect(row).toMatchObject({ status: "unavailable", quotaUnknown: true, windows: [], error: GEMINI_ULTRA_QUOTA_UNKNOWN });
      expect(row).not.toHaveProperty("geminiUltra");
    });
  }

  test("the previous CLI import fails before reading or uploading data", async () => {
    const unexpectedFetch = () => { throw new Error("Unexpected gateway request"); };
    await expect(runGatewayCommand(["gemini-ultra", "import"], { identity }, {
      fetch: Object.assign(unexpectedFetch, { preconnect: unexpectedFetch }),
      kubectl: () => { throw new Error("Unexpected Kubernetes call"); },
    })).rejects.toThrow("Usage: ais gateway");
  });
});

describe("Google AI Ultra allowance via the local omp command", () => {
  test("normal and manual limits requests join one child, strip private data, and recheck the AIS account", async () => {
    const rig = await ompLimitsFixture();
    try {
      await rig.write(ompPayload(ompReport()));
      expect((await rig.t3()).status).toBe(200);
      expect(await rig.runs()).toBe(0);
      const responses = await Promise.all([rig.limits(), rig.limits(true), rig.limits()]);
      for (const response of responses) {
        expect(response.status).toBe(200);
        const text = await response.text();
        expect(text).not.toContain("SYNTHETIC_FIXTURE");
        expect(text).not.toContain("sample@example.test");
        expect(JSON.parse(text).limits[0]).toMatchObject({
          status: "live", windows: [], geminiUltra: { capturedAt: ULTRA_NOW, remainingPercent: 73.5 },
        });
      }
      expect(await rig.runs()).toBe(1);
      await rig.setGrant({ sub: OTHER_SUBJECT });
      expect(await onlyRow(await rig.limits())).toMatchObject({ quotaUnknown: true, status: "unavailable" });
      expect(await rig.runs()).toBe(1);
      await rig.setGrant({ sub: ULTRA_SUBJECT });
      rig.advance(60_000);
      await rig.writeRaw("SYNTHETIC_FIXTURE_bad_output");
      expect(await onlyRow(await rig.limits())).not.toHaveProperty("geminiUltra");
      expect(await rig.runs()).toBe(2);
    } finally {
      await rig.clean();
    }
  });

  test("rejects old, redacted, unbound, conflicting, stale, future and missing command reports", async () => {
    const withScope = (accountId: string, modelId?: string) => {
      const report = ompReport();
      report.limits[0]!.scope = { ...report.limits[0]!.scope, accountId, modelId };
      return report;
    };
    const conflict = ompReport();
    conflict.limits[0]!.amount.remainingFraction = 0.9;
    const entries = [
      ompPayload(withScope(ULTRA_SUBJECT, "gemini-4-neon")),
      ompPayload({ ...withScope("SY*"), metadata: { accountId: "SY*" } }),
      ompPayload({ ...ompReport(), metadata: {} }),
      ompPayload(withScope(OTHER_SUBJECT)),
      ompPayload(ompReport(), ompReport(11)),
      ompPayload(conflict),
      ompPayload({ ...ompReport(), fetchedAt: ULTRA_NOW - 300_000 }),
      ompPayload({ ...ompReport(), fetchedAt: ULTRA_NOW + 1 }),
      ompPayload(ompReport(50, ULTRA_NOW - 1)),
      ompPayload(),
    ];
    const rig = await ompLimitsFixture();
    try {
      for (const [index, raw] of entries.entries()) {
        if (index > 0) rig.advance(60_000);
        await rig.write({ ...raw, generatedAt: ULTRA_NOW + index * 60_000,
          reports: raw.reports.map((report) => {
            const typed = report as ReturnType<typeof ompReport>;
            return { ...typed, fetchedAt: typed.fetchedAt + index * 60_000 };
          }) });
        const row = await onlyRow(await rig.limits());
        expect(row).toMatchObject({ quotaUnknown: true, status: "unavailable" });
        expect(row).not.toHaveProperty("geminiUltra");
      }
      expect(await rig.runs()).toBe(entries.length);
    } finally {
      await rig.clean();
    }
  });

  test("rejects reports when the AIS subject changes while the child runs", async () => {
    let subject = ULTRA_SUBJECT;
    const read = createGeminiUltraLimits(async () => subject, async () => {
      subject = OTHER_SUBJECT;
      return ompPayload(ompReport());
    }, () => ULTRA_NOW);
    expect(await read(identity)).toBeUndefined();
  });

  test("times out a live child and refuses to enable the source in a pod", async () => {
    const rig = await ompLimitsFixture();
    try {
      await rig.writeRaw("hang");
      expect(await rig.read(500)).toBeUndefined();
      expect(await rig.runs()).toBe(1);
      await rig.writeRaw("x".repeat(256 * 1024 + 1));
      expect(await rig.read(500)).toBeUndefined();
      expect(await rig.runs()).toBe(2);
    } finally {
      await rig.clean();
    }
    const getSubject = async () => ULTRA_SUBJECT;
    expect(hostOmpUltraLimits({ HOME: process.cwd() }, getSubject, Date.now)).toBeUndefined();
    expect(hostOmpUltraLimits({
      HOME: process.cwd(), AIS_GATEWAY_HOST_OMP_ULTRA: "1", KUBERNETES_SERVICE_HOST: "kubernetes.test",
    }, getSubject, Date.now)).toBeUndefined();
  });
});
