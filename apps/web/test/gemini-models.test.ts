import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mapGatewayLimits } from "../../../src/identities/gateway-limits-reader.ts";
import { ALL_EXPIRED, FIXTURE_NOW_MS, HEADROOM, MIXED, RATE_LIMITED, WEB_FIVE_HOUR_PERCENT, WEB_WEEKLY_PERCENT } from "../../../test/fixtures/gemini-antigravity-limits.ts";
import { GeminiWindows, geminiModelRows } from "../src/features/accounts/limit-parts.tsx";
import type { ToolLimitResult } from "../src/types/api.ts";

/**
 * The Gemini card of the Limits page shows the Antigravity per-model quota (percent, reset, hold) from the console payload. The payload
 * here is the real mapping of the fake gateway answer, so the figures the page prints are the ones that the console would send.
 */
const rowsOf = (body: unknown): ToolLimitResult[] => mapGatewayLimits(body) as unknown as ToolLimitResult[];
const html = (row: ToolLimitResult) => renderToStaticMarkup(createElement(GeminiWindows, { windows: row.windows, holds: row.holds, nowMs: FIXTURE_NOW_MS }));
const login = (rows: ToolLimitResult[], name: string) => rows.find((r) => r.identity.name === name)!;

describe("Gemini limits card (Antigravity per-model quota)", () => {
  test("headroom: each model shows its own percentage and bar, and the 3% and 4% web figures never appear", () => {
    const view = html(login(rowsOf(HEADROOM), "sample-headroom"));
    expect(view).toContain("gemini-4-neon");
    expect(view).toContain("gemini-4-sonar");
    expect(view).toContain(">12%<");
    expect(view).toContain(">32%<"); // 31.5, shown whole
    expect(view).not.toContain(`>${WEB_FIVE_HOUR_PERCENT}%<`);
    expect(view).not.toContain(`>${WEB_WEEKLY_PERCENT}%<`);
    expect(view).not.toContain("Current usage");
    expect(view).not.toContain("Weekly limit");
    expect(view).not.toContain("model-hold");
  });

  test("rate-limited: the held model shows 100% and Held until its time; the free model shows no hold", () => {
    const row = login(rowsOf(RATE_LIMITED), "sample-held");
    const rows = geminiModelRows(row.windows, row.holds, FIXTURE_NOW_MS);
    expect(rows.map((r) => [r.model, r.window.usedPercent, r.hold?.scope, r.hold ? new Date(r.hold.until).toISOString() : undefined])).toEqual([
      ["gemini-4-neon", 100, "model", "2026-12-07T06:00:00.000Z"],
      ["gemini-4-sonar", 40, undefined, undefined],
    ]);
    const view = html(row);
    expect(view).toContain(">100%<");
    expect(view).toContain(">40%<");
    expect(view.match(/data-slot="model-hold"/g)).toHaveLength(1);
    expect(view).toContain("Held until");
  });

  test("a hold that has ended is not shown", () => {
    const row = login(rowsOf(RATE_LIMITED), "sample-held");
    expect(geminiModelRows(row.windows, row.holds, Date.parse("2026-12-07T06:00:01.000Z")).every((r) => r.hold === undefined)).toBe(true);
  });

  test("all accounts expired: no model rows and no percentage, only the plain sentence", () => {
    for (const row of rowsOf(ALL_EXPIRED)) {
      const view = html(row);
      expect(view).toContain("No per-model Antigravity quota reported");
      expect(view).not.toContain("%");
    }
  });

  test("mixed: every login shows its own models, and a login with only the web windows shows none", () => {
    const rows = rowsOf(MIXED);
    expect(html(login(rows, "sample-headroom"))).toContain(">12%<");
    expect(html(login(rows, "sample-held"))).toContain("Held until");
    expect(html(login(rows, "sample-expired"))).toContain("No per-model");
    const webOnly = html(login(rows, "sample-web-only"));
    expect(webOnly).toContain("No per-model");
    expect(webOnly).not.toContain(`${WEB_FIVE_HOUR_PERCENT}%`);
  });
});
