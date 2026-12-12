import { describe, expect, test } from "bun:test";
import { formatLimitsReport } from "../../../src/cli/limits/report.ts";
import type { ToolLimitResult } from "../../../src/cli/limits/types.ts";

const NOW = new Date("2026-12-12T10:00:00.000Z");
const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, "");
const ledger = { status: "ok" as const, since: "2026-12-05T10:00:00.000Z", until: NOW.toISOString(), days: 7, requests: 42, inputTokens: 12_300, outputTokens: 4_500 };
const row = (extra: Partial<ToolLimitResult> = {}): ToolLimitResult => ({
  toolName: "gemini",
  provider: "gemini",
  identity: { name: "sample-ultra", label: "sample-ultra", configDir: "" },
  windows: [],
  status: "unavailable",
  quotaUnknown: true,
  error: "AIS cannot read the quota of this Google AI Ultra login, so the limit is unknown.",
  ledger,
  holds: [{ kind: "quota", until: "2026-12-12T12:00:00.000Z", reason: "RESOURCE_EXHAUSTED" }],
  ...extra,
} as ToolLimitResult);

describe("ais limits for a Google AI Ultra login", () => {
  test("the full card says the quota is unknown, shows gateway usage and the hold", () => {
    const out = strip(formatLimitsReport([row()], NOW, "⠋", { width: 120, columns: false, compact: false }));
    expect(out).toContain("quota unknown");
    expect(out).toContain("AIS cannot read the quota");
    expect(out).toContain("gateway usage, last 7 days: 42 requests, 12.3k input, 4.5k output");
    expect(out).toContain("held");
    expect(out).not.toMatch(/\d+%/);
  });

  test("the compact line keeps the row: quota unknown, gateway use and held, no percentage", () => {
    const out = strip(formatLimitsReport([row()], NOW, "⠋", { width: 120, columns: false, compact: true }));
    expect(out).toContain("quota unknown; 42 gateway requests, 7d");
    expect(out).toContain("held");
    expect(out).not.toMatch(/\d+%/);
  });

  test("both reports show the source capture time independently of the reset and render time", () => {
    const capturedAt = "2026-12-12T09:30:12.345Z";
    const resetAt = Date.parse("2026-12-12T12:00:00.000Z");
    const result = row({
      status: "cached",
      quotaUnknown: undefined,
      capturedAt: NOW.toISOString(),
      windows: [{ label: "month", category: "month", usedPercent: 26.5, resetsAtMs: resetAt }],
      geminiUltra: {
        capturedAt: Date.parse(capturedAt),
        remainingPercent: 73.5,
        resetAt,
        modelShares: [{ model: "gemini-4-neon", percent: 90.9 }],
      },
    });
    for (const compact of [false, true]) {
      const out = strip(formatLimitsReport([result], NOW, undefined, { width: 120, columns: false, compact }));
      expect(out).toContain(`Captured at ${capturedAt}`);
      expect(out).toContain("73.5% remaining");
      expect(out).toContain("resets in 2h");
      expect(out).toContain("gemini-4-neon 90.9%");
    }
  });

  test("an unread ledger shows no count in either form", () => {
    const bad = row({ ledger: { ...ledger, status: "error", requests: undefined, inputTokens: undefined, outputTokens: undefined, error: "the gateway ledger could not be read" } });
    const full = strip(formatLimitsReport([bad], NOW, "⠋", { width: 120, columns: false, compact: false }));
    const compact = strip(formatLimitsReport([bad], NOW, "⠋", { width: 120, columns: false, compact: true }));
    expect(full).toContain("not read");
    expect(compact).toContain("gateway usage not read");
    expect(`${full}${compact}`).not.toContain("0 request");
  });
});
