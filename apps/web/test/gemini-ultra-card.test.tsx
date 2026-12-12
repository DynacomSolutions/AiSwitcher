import { describe, expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { mapGatewayLimits } from "../../../src/identities/gateway-limits-reader.ts";
import { AccountCard } from "../src/features/accounts/account-card.tsx";
import type { Account } from "../src/features/accounts/model.ts";
import { RefreshProvider } from "../src/features/accounts/refresh-context.tsx";
import type { ToolLimitResult } from "../src/types/api.ts";

/** The real full and compact account cards of a Google AI Ultra login, drawn from the real mapping of a synthetic gateway answer. */
const SINCE = { since: "2026-12-05T10:00:00.000Z", until: "2026-12-12T10:00:00.000Z", days: 7 };
const row = (ledger: unknown): ToolLimitResult =>
  mapGatewayLimits({ limits: [{ provider: "gemini", identity: "sample-ultra", status: "unavailable", quotaUnknown: true, error: "AIS cannot read the quota of this Google AI Ultra login, so the limit is unknown.", ledger, holds: [{ kind: "quota", until: "2026-12-12T12:00:00.000Z", reason: "RESOURCE_EXHAUSTED", family: "Gemini" }] }] })[0] as unknown as ToolLimitResult;

const account = (limits: ToolLimitResult[]): Account => ({
  key: "gemini/sample-ultra", provider: "gemini", name: "sample-ultra", label: "sample-ultra", colour: "#8844cc",
  identity: null, wrapped: false, readOnly: true, retired: false, leftOut: false, exclusion: undefined, pools: [],
  auth: null, state: "ok", limits, primaryLimit: limits[0] ?? null, accountInfo: undefined, worstPercent: null, worstResetsAtMs: null,
  autoResetSupported: false, claim: undefined, attention: false,
} as unknown as Account);

const card = (variant: "full" | "compact", limits: ToolLimitResult[]): string =>
  renderToStaticMarkup(
    createElement(QueryClientProvider, { client: new QueryClient() },
      createElement(MemoryRouter, null,
        createElement(RefreshProvider, { children: () => createElement(AccountCard, { account: account(limits), sections: { login: "ready", limits: "ready" }, variant }) }))),
  );

describe("Google AI Ultra account card", () => {
  for (const variant of ["full", "compact"] as const) {
    test(`${variant}: the badge says quota unknown, the card shows gateway usage and the hold, and no bar or percentage`, () => {
      const html = card(variant, [row({ ...SINCE, status: "ok", requests: 12, inputTokens: 3400, outputTokens: 560 })]);
      expect(html).toContain("Quota unknown");
      expect(html).not.toContain(">Unavailable<");
      expect(html).toContain("AIS cannot read the quota");
      expect(html).toContain("Gateway usage, last 7 days");
      expect(html).toContain("12 requests");
      expect(html).toContain("RESOURCE_EXHAUSTED");
      expect(html).not.toContain("role=\"progressbar\"");
      expect(html).not.toMatch(/\d+(\.\d+)?%/);
    });

    test(`${variant}: an unread ledger and no activity are told in words, with no count`, () => {
      const failed = card(variant, [row({ ...SINCE, status: "error", error: "the gateway ledger could not be read" })]);
      expect(failed).toContain("the gateway ledger could not be read");
      expect(failed).not.toContain("0 requests");
      expect(card(variant, [row({ ...SINCE, status: "no-activity" })])).toContain("No request through the gateway in this period.");
    });
  }

  test("compact: the unknown quota still shows when another row of the account has bars", () => {
    const live = { ...row(undefined), status: "live", quotaUnknown: undefined, error: undefined, windows: [{ label: "5 hours", category: "session", usedPercent: 33, resetsAtMs: Date.parse("2026-12-12T15:00:00.000Z") }] } as unknown as ToolLimitResult;
    const html = card("compact", [live, row({ ...SINCE, status: "ok", requests: 3 })]);
    expect(html).toContain("33");
    expect(html).toContain("AIS cannot read the quota");
    expect(html).toContain("3 requests");
  });
});
