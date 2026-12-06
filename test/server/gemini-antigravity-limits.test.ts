import { describe, expect, test } from "bun:test";
import { loadGatewayLimits } from "../../src/identities/gateway-limits-reader.ts";
import { mergeGatewayLimits } from "../../src/server/gateway-limits.ts";
import { formatLimitsReport } from "../../src/cli/limits/report.ts";
import { ALL_EXPIRED, FIXTURE_NOW_MS, FULL, HEADROOM, MIXED, READ_FAILURE } from "./gemini-antigravity-fixture.ts";

/**
 * Owner order (7 Dec 2026): the console Limits page shows the account-level Antigravity windows (5 hours and weekly) that the gateway reads
 * from `retrieveUserQuotaSummary`, the same windows that its hold and reserve check use. They are labelled Antigravity, not Gemini web.
 * The account has no per-model quota, so no per-model row exists.
 */
const admin = { url: "http://admin.test", token: "tok-SYNTHETIC_FIXTURE" };
type Win = { label: string; usedPercent: number; model?: string; resetsAtMs?: number; resetsAt?: string; category: string };
const consolePayload = async (body: unknown) => {
  const fake = (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
  const view = await loadGatewayLimits({ admin, fetch: fake, provider: "gemini" });
  return (await mergeGatewayLimits({ results: [] }, view, {}, async () => [])) as { results: Array<{ toolName: string; identity: { name: string }; status: string; windows: Win[]; holds?: unknown[]; error?: string; loginRevoked?: boolean }> };
};
const rowOf = (payload: Awaited<ReturnType<typeof consolePayload>>, name: string) => payload.results.find((r) => r.identity.name === name)!;
const FIVE = "Antigravity usage (5 hours)";
const WEEK = "Antigravity weekly limit";

describe("console Limits payload for Gemini: the account-level Antigravity windows", () => {
  test("headroom: the 5-hour and weekly windows with their percent and reset, labelled Antigravity (snapshot of the row sent to the web view)", async () => {
    const row = rowOf(await consolePayload(HEADROOM), "sample-headroom");
    expect(row as unknown).toEqual({
      toolName: "gemini",
      provider: "google",
      identity: { name: "sample-headroom", label: "sample-headroom", configDir: "" },
      gatewayManaged: true,
      gatewayPoolMember: true,
      windows: [
        { label: FIVE, category: "session", usedPercent: 12, model: "Gemini", resetsAt: expect.any(String), resetsAtMs: Date.parse("2026-12-07T04:00:00.000Z") },
        { label: WEEK, category: "week", usedPercent: 31.5, model: "Gemini", resetsAt: expect.any(String), resetsAtMs: Date.parse("2026-12-12T00:00:00.000Z") },
      ],
      status: "live",
      capturedAt: "2026-12-06T23:59:00.000Z",
    });
  });

  test("a full 5-hour window shows 100% with its reset and the hold, and no per-model row exists", async () => {
    const row = rowOf(await consolePayload(FULL), "sample-full");
    expect(row.windows.map((w) => [w.label, w.usedPercent, w.resetsAtMs])).toEqual([
      [FIVE, 100, Date.parse("2026-12-07T04:00:00.000Z")],
      [WEEK, 60, Date.parse("2026-12-12T00:00:00.000Z")],
    ]);
    expect(row.holds).toEqual([{ kind: "quota", until: "2026-12-07T04:00:00.000Z", reason: "QUOTA_EXHAUSTED" }]);
    expect(row.windows.some((w) => w.category === "other")).toBe(false);
  });

  test("all accounts expired: every login row is unavailable with its reason and no window, so no zero shows as usage", async () => {
    const payload = await consolePayload(ALL_EXPIRED);
    const logins = payload.results.filter((r) => r.identity.name !== "agent-pool");
    expect(logins.map((r) => [r.identity.name, r.status, r.windows.length, r.loginRevoked])).toEqual([["sample-expired", "unavailable", 0, true], ["sample-expired-2", "unavailable", 0, true]]);
    expect(logins.every((r) => r.error?.includes("login is dead"))).toBe(true);
  });

  test("a failed read keeps its error and shows no window and no zero", async () => {
    const row = rowOf(await consolePayload(READ_FAILURE), "sample-failed");
    expect(row.status).toBe("unavailable");
    expect(row.windows).toEqual([]);
    expect(row.error).toBe("Google refused the quota summary (HTTP 503)");
  });

  test("mixed pool: each login keeps its own windows or its own error", async () => {
    const payload = await consolePayload(MIXED);
    expect(payload.results.map((r) => [r.identity.name, r.status, r.windows.map((w) => `${w.label}=${w.usedPercent}`)])).toEqual([
      ["agent-pool", "unavailable", []],
      ["sample-expired", "unavailable", []],
      ["sample-failed", "unavailable", []],
      ["sample-full", "live", [`${FIVE}=100`, `${WEEK}=60`]],
      ["sample-headroom", "live", [`${FIVE}=12`, `${WEEK}=31.5`]],
    ]);
  });

  test("ais limits prints the Antigravity labels and never Gemini web wording", async () => {
    const payload = await consolePayload(MIXED);
    const rows = payload.results as unknown as Parameters<typeof formatLimitsReport>[0];
    const text = formatLimitsReport(rows, new Date(FIXTURE_NOW_MS)).replace(/\x1b\[[0-9;]*m/g, "");
    expect(text).toContain(FIVE);
    expect(text).toContain(WEEK);
    expect(text).not.toContain("Current usage");
    expect(text).not.toContain("Weekly limit");
  });
});
