import { describe, expect, test } from "bun:test";
import { loadGatewayLimits } from "../../src/identities/gateway-limits-reader.ts";
import { mergeGatewayLimits } from "../../src/server/gateway-limits.ts";
import { formatLimitsReport } from "../../src/cli/limits/report.ts";
import { ALL_EXPIRED, FIXTURE_NOW_MS, HEADROOM, MIXED, RATE_LIMITED, WEB_FIVE_HOUR_PERCENT, WEB_WEEKLY_PERCENT } from "../fixtures/gemini-antigravity-limits.ts";

/**
 * Owner order (7 Dec 2026): the console Limits page shows the Antigravity (agy) per-model quota that the gateway serves and holds for
 * Gemini, never the aggregate Gemini web windows (`five-hour`, `seven-day`).
 */
const admin = { url: "http://admin.test", token: "tok-SYNTHETIC_FIXTURE" };
const consolePayload = async (body: unknown) => {
  const fake = (async () => new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
  const view = await loadGatewayLimits({ admin, fetch: fake, provider: "gemini" });
  return (await mergeGatewayLimits({ results: [] }, view, {}, async () => [])) as { results: Array<{ toolName: string; identity: { name: string }; status: string; windows: Array<{ label: string; usedPercent: number; model?: string; resetsAtMs?: number; resetsAt?: string; category: string }>; holds?: unknown[]; error?: string; loginRevoked?: boolean }> };
};
const rowOf = (payload: Awaited<ReturnType<typeof consolePayload>>, name: string) => payload.results.find((r) => r.identity.name === name)!;
const webPercents = new Set([WEB_FIVE_HOUR_PERCENT, WEB_WEEKLY_PERCENT]);

describe("console Limits payload for Gemini: Antigravity per-model quota, never the Gemini web windows", () => {
  test("headroom: one row per model with its percent and reset, sorted by model; the 3% and 4% web figures are not sent", async () => {
    const payload = await consolePayload(HEADROOM);
    const row = rowOf(payload, "sample-headroom");
    expect(row.status).toBe("live");
    expect(row.windows.map((w) => [w.label, w.model, w.usedPercent, w.category, w.resetsAtMs])).toEqual([
      ["gemini-4-neon", "gemini-4-neon", 12, "other", Date.parse("2026-12-07T03:00:00.000Z")],
      ["gemini-4-sonar", "gemini-4-sonar", 31.5, "other", Date.parse("2026-12-07T05:00:00.000Z")],
    ]);
    // The exact row that the console sends to the web view.
    expect(row as unknown).toEqual({
      toolName: "gemini",
      provider: "google",
      identity: { name: "sample-headroom", label: "sample-headroom", configDir: "" },
      gatewayManaged: true,
      gatewayPoolMember: true,
      windows: [
        { label: "gemini-4-neon", category: "other", usedPercent: 12, model: "gemini-4-neon", resetsAt: expect.any(String), resetsAtMs: Date.parse("2026-12-07T03:00:00.000Z") },
        { label: "gemini-4-sonar", category: "other", usedPercent: 31.5, model: "gemini-4-sonar", resetsAt: expect.any(String), resetsAtMs: Date.parse("2026-12-07T05:00:00.000Z") },
      ],
      status: "live",
      capturedAt: "2026-12-06T23:59:00.000Z",
    });
    expect(row.windows.some((w) => webPercents.has(w.usedPercent) || /Current usage|Weekly limit/.test(w.label))).toBe(false);
  });

  test("rate-limited: the full model is 100% and carries its hold; the other model keeps its own percent", async () => {
    const row = rowOf(await consolePayload(RATE_LIMITED), "sample-held");
    expect(row.windows.map((w) => [w.model, w.usedPercent])).toEqual([["gemini-4-neon", 100], ["gemini-4-sonar", 40]]);
    expect(row.holds).toEqual([{ kind: "quota", until: "2026-12-07T06:00:00.000Z", reason: "QUOTA_EXHAUSTED", model: "gemini-4-neon" }]);
  });

  test("all accounts expired: every login row is unavailable with its reason and no window, so nothing shows as usage", async () => {
    const payload = await consolePayload(ALL_EXPIRED);
    const logins = payload.results.filter((r) => r.identity.name !== "agent-pool");
    expect(logins.map((r) => [r.identity.name, r.status, r.windows.length, r.loginRevoked])).toEqual([["sample-expired", "unavailable", 0, true], ["sample-expired-2", "unavailable", 0, true]]);
    expect(logins.every((r) => r.error?.includes("login is dead"))).toBe(true);
  });

  test("mixed: each login keeps its own rows; a login with only the web windows is an honest unavailable row", async () => {
    const payload = await consolePayload(MIXED);
    expect(payload.results.map((r) => [r.identity.name, r.status, r.windows.length])).toEqual([
      ["agent-pool", "unavailable", 0],
      ["sample-expired", "unavailable", 0],
      ["sample-headroom", "live", 2],
      ["sample-held", "live", 2],
      ["sample-web-only", "unavailable", 0],
    ]);
    expect(rowOf(payload, "sample-web-only").error).toContain("per-model Antigravity quota");
    for (const r of payload.results) expect(r.windows.some((w) => webPercents.has(w.usedPercent) && !w.model)).toBe(false);
  });

  test("ais limits prints the per-model rows and never the web page windows", async () => {
    const payload = await consolePayload(MIXED);
    const rows = payload.results as unknown as Parameters<typeof formatLimitsReport>[0];
    const text = formatLimitsReport(rows, new Date(FIXTURE_NOW_MS)).replace(/\x1b\[[0-9;]*m/g, "");
    expect(text).toContain("gemini-4-neon");
    expect(text).toContain("gemini-4-sonar");
    expect(text).not.toContain("Current usage");
    expect(text).not.toContain("Weekly limit");
  });
});
