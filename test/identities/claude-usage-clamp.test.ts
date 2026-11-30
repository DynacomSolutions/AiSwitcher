import { describe, expect, test } from "bun:test";
import { parseUsageBody } from "../../src/identities/claude-usage-api.ts";

const STAMP = "2026-11-30T05:00:00.000Z";

// Row 24.471 finding: the Claude usage read clamps a provider figure to 0..100 in window(), and the gateway poll
// for Claude members (pool adapter, then fetchMemberUsage) goes through it. A raw figure above 100 never reaches a row.
describe("claude usage windows are clamped", () => {
  test("a figure above 100 reads as 100 and one below 0 reads as 0", () => {
    const u = parseUsageBody({ five_hour: { utilization: 140.5 }, seven_day: { utilization: -3 } }, STAMP);
    expect(u.fiveHour?.utilization).toBe(100);
    expect(u.sevenDay?.utilization).toBe(0);
  });
});
