import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { mapGatewayLimits } from "../../../src/identities/gateway-limits-reader.ts";
import { ALL_EXPIRED, FULL, HEADROOM, MIXED, READ_FAILURE } from "../../../test/server/gemini-antigravity-fixture.ts";
import { GeminiWindows, LedgerBlock, QuotaUnknownRow } from "../src/features/accounts/limit-parts.tsx";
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

describe("Google AI Ultra card (unknown quota and gateway usage)", () => {
  const ultra = (ledger: unknown): ToolLimitResult =>
    mapGatewayLimits({ limits: [{ provider: "gemini", identity: "sample-ultra", status: "unavailable", quotaUnknown: true, error: "AIS cannot read the quota of this Google AI Ultra login", ledger, holds: [{ kind: "quota", until: "2026-12-12T12:00:00.000Z", reason: "RESOURCE_EXHAUSTED", family: "Gemini" }] }] })[0] as unknown as ToolLimitResult;
  const window = { since: "2026-12-05T10:00:00.000Z", until: "2026-12-12T10:00:00.000Z", days: 7 };
  const view = (row: ToolLimitResult) => renderToStaticMarkup(createElement("div", null, createElement(QuotaUnknownRow, { reason: row.error }), createElement(LedgerBlock, { ledger: row.ledger! })));

  test("an unknown quota shows no percentage and no zero, and the ledger shows real counts", () => {
    const html = view(ultra({ ...window, status: "ok", requests: 12, inputTokens: 3400, outputTokens: 560 }));
    expect(html).toContain("Unknown");
    expect(html).toContain("AIS cannot read the quota");
    expect(html).toContain("Gateway usage, last 7 days");
    expect(html).toContain("12 requests");
    expect(html).not.toContain("%");
  });

  test("no activity and a failed ledger are told apart in words", () => {
    expect(view(ultra({ ...window, status: "no-activity" }))).toContain("No request through the gateway in this period.");
    const failed = view(ultra({ ...window, status: "error", error: "the gateway ledger could not be read" }));
    expect(failed).toContain("the gateway ledger could not be read");
    expect(failed).not.toContain("0 requests");
  });
});
