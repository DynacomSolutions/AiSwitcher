import { describe, expect, test } from "bun:test";
import { runGatewayCommand } from "../../src/cli/gateway/dispatch.ts";
import { createAdminApp, type AdminLimitRow } from "../../src/gateway/admin.ts";
import { GEMINI_ULTRA_QUOTA_UNKNOWN } from "../../src/gateway/gemini-quota.ts";
import { MemoryGatewayStore } from "../../src/gateway/store.ts";

const NOW = new Date("2026-12-12T12:00:00.000Z");
const ADMIN = "SYNTHETIC_FIXTURE_admin";
const identity = "sample-ultra";
const subject = "SYNTHETIC_FIXTURE_subject_a";
const otherSubject = "SYNTHETIC_FIXTURE_subject_b";
const usage = { capturedAt: NOW.getTime(), remainingPercent: 73.5 };
const headers = { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" };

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
