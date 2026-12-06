import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mapGatewayLimits } from "../../../src/identities/gateway-limits-reader.ts";
import { ALL_EXPIRED, FULL, HEADROOM, MIXED, READ_FAILURE } from "../../../test/server/gemini-antigravity-fixture.ts";
import { GeminiWindows } from "../src/features/accounts/limit-parts.tsx";
import type { ToolLimitResult } from "../src/types/api.ts";

/**
 * The Gemini card of the Limits page shows the account-level Antigravity windows (5 hours and weekly). The payload here is the real
 * mapping of the fake gateway answer, so the percentages the page prints are the ones that the console would send. The card gets no
 * windows for an unavailable row, as the account card does.
 */
const rowsOf = (body: unknown): ToolLimitResult[] => mapGatewayLimits(body) as unknown as ToolLimitResult[];
const html = (row: ToolLimitResult) => renderToStaticMarkup(createElement(GeminiWindows, { windows: row.status === "unavailable" ? [] : row.windows }));
const login = (rows: ToolLimitResult[], name: string) => rows.find((r) => r.identity.name === name)!;

describe("Gemini limits card (Antigravity account windows)", () => {
  test("headroom: both windows show the right percentage under the Antigravity labels", () => {
    const view = html(login(rowsOf(HEADROOM), "sample-headroom"));
    expect(view).toContain("Antigravity usage (5 hours)");
    expect(view).toContain("Antigravity weekly limit");
    expect(view).toContain(">12%<");
    expect(view).toContain(">32%<"); // 31.5, shown whole
    expect(view).not.toContain("Current usage");
    expect(view).not.toContain("Weekly limit");
  });

  test("a full window shows 100% and the weekly window keeps its own figure", () => {
    const view = html(login(rowsOf(FULL), "sample-full"));
    expect(view).toContain(">100%<");
    expect(view).toContain(">60%<");
  });

  test("all accounts expired and a failed read: Unavailable rows and no percentage, never a zero", () => {
    for (const row of [...rowsOf(ALL_EXPIRED), ...rowsOf(READ_FAILURE)].filter((r) => r.identity.name !== "agent-pool")) {
      const view = html(row);
      expect(view.match(/Unavailable/g)).toHaveLength(2);
      expect(view).not.toContain("%");
    }
  });

  test("mixed pool: every login shows its own percentages or its own Unavailable rows", () => {
    const rows = rowsOf(MIXED);
    expect(html(login(rows, "sample-headroom"))).toContain(">12%<");
    expect(html(login(rows, "sample-full"))).toContain(">100%<");
    expect(html(login(rows, "sample-expired"))).toContain("Unavailable");
    expect(html(login(rows, "sample-failed"))).toContain("Unavailable");
  });
});
