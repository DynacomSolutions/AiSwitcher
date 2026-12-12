import { describe, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { GEMINI_ULTRA_QUOTA_UNKNOWN } from "../../../src/gateway/gemini-quota.ts";
import { MemoryRefreshBackend } from "../../../src/gateway/refresh-guard.ts";
import { startGateway } from "../../../src/gateway/serve.ts";
import { MemoryGatewayStore } from "../../../src/gateway/store.ts";
import { MANUAL_REFRESH_MIN_AGE_MS } from "../../../src/gateway/usage-source.ts";
import { mapGatewayLimits } from "../../../src/identities/gateway-limits-reader.ts";
import { ALL_EXPIRED, FULL, HEADROOM, MIXED, READ_FAILURE } from "../../../test/server/gemini-antigravity-fixture.ts";
import { AccountCard } from "../src/features/accounts/account-card.tsx";
import type { Account } from "../src/features/accounts/model.ts";
import { GeminiWindows, LedgerBlock, QuotaUnknownRow } from "../src/features/accounts/limit-parts.tsx";
import { RefreshProvider } from "../src/features/accounts/refresh-context.tsx";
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

describe("Google AI Ultra allowance display", () => {
  const capturedAt = Date.parse("2026-12-12T12:00:00.000Z");
  const resetAt = Date.parse("2026-12-30T00:00:00.000Z");
  const renderAllowance = (variant: "full" | "compact", usage: unknown, now = capturedAt) => {
    const clock = spyOn(Date, "now").mockReturnValue(now);
    try {
      return card(variant, allowance(usage));
    } finally {
      clock.mockRestore();
    }
  };
  const modelShares = [{ model: "gemini-4-neon", percent: 92.5 }, { model: "gemini-4-hydrogen", percent: 7.5 }];
  const allowance = (geminiUltra: unknown): ToolLimitResult[] => rowsOf({ limits: [{
    provider: "gemini", identity: "sample-ultra", status: "live", windows: [],
    ledger: { ...SINCE, status: "no-activity" }, geminiUltra,
  }] });

  for (const variant of ["full", "compact"] as const) {
    test(`${variant}: shows a monthly allowance with its reset, model shares and ledger`, () => {
      const html = renderAllowance(variant, { capturedAt, remainingPercent: 73.5, resetAt, modelShares });
      expect(html).toContain("26.5% used");
      expect(html).toContain("73.5% remaining");
      expect(html).toContain("30 Dec");
      expect(html).toContain("Checked");
      expect(html).toContain("Share of usage by model");
      expect(html).toContain("gemini-4-neon");
      expect(html).toContain("92.5%");
      expect(html).toContain("No request through the gateway in this period.");
      expect(html).not.toContain("Antigravity");
      expect(html).not.toContain("Quota unknown");
    });

    test(`${variant}: hides a reading when it expires`, () => {
      const expired = renderAllowance(variant, { capturedAt, remainingPercent: 73.5 }, capturedAt + 60_000);
      expect(expired).toContain("Usage reading expired");
      expect(expired).not.toContain("73.5% remaining");
    });

    test(`${variant}: distinguishes zero remaining from an omitted percentage`, () => {
      const exhausted = renderAllowance(variant, { capturedAt, remainingPercent: 0 });
      expect(exhausted).toContain("0% remaining");
      expect(exhausted).not.toContain("Model usage shares unavailable");
      expect(exhausted).toContain("Reset time unknown");
      expect(renderAllowance(variant, { capturedAt })).not.toContain("% remaining");
    });
  }
});

test("pod limits keep the Ultra account unknown and the Antigravity reading separate", async () => {
  const adminToken = "SYNTHETIC_FIXTURE_cluster_gateway_admin";
  const ultra = "sample-ultra";
  const antigravity = "sample-antigravity";
  const ultraToken = "SYNTHETIC_FIXTURE_ultra_access";
  const antigravityToken = "SYNTHETIC_FIXTURE_antigravity_access";
  const upstreamAccounts: Array<string | null> = [];
  const credentialReads: string[] = [];
  const realNow = Date.now;
  let clockOffset = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => realNow() + clockOffset);
  const pod = Bun.env.KUBERNETES_SERVICE_HOST;
  Bun.env.KUBERNETES_SERVICE_HOST = "kubernetes.test";
  let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
  try {
    gateway = await startGateway({ port: 0, adminPort: 0, databaseUrl: "postgres://unused", adminToken, handleSignals: false }, {
      host: "127.0.0.1",
      noHeartbeat: true,
      openStore: () => new MemoryGatewayStore(),
      migrate: async () => undefined,
      refreshBackend: new MemoryRefreshBackend(),
      now: () => new Date(Date.now()),
      creds: {
        get: async (_provider, identity) => {
          credentialReads.push(identity);
          if (identity === ultra) return { identity, accessToken: ultraToken, geminiRoute: "google-ai-plan" };
          if (identity === antigravity) return { identity, accessToken: antigravityToken, geminiRoute: "antigravity", projectId: "SYNTHETIC_FIXTURE_project" };
          throw new Error("Unexpected credential request");
        },
        refreshAfter401: async () => { throw new Error("Unexpected credential refresh"); },
      },
      fetch: Object.assign(async (input: string | URL | Request, init?: RequestInit) => {
        upstreamAccounts.push(new Headers(init?.headers).get("authorization"));
        if (!String(input).endsWith(":retrieveUserQuotaSummary")) return new Response(null, { status: 403 });
        return Response.json({ quotaSummary: { buckets: [{ bucketId: "gemini-5h", remainingFraction: 0.5 }] } });
      }, { preconnect: () => {} }),
      canonical: async (_provider, name) => name,
      identityState: async () => "ok",
      poolMembers: async (provider) => provider === "gemini" ? [ultra, antigravity] : [],
      keepAliveAccounts: async () => [],
      otel: null,
      drain: { settleQuietMs: 30, settleMaxMs: 300 },
    });
    const deadline = Date.now() + 2_000;
    while (!gateway.ready() && Date.now() < deadline) await Bun.sleep(10);
    expect(gateway.ready()).toBe(true);

    const base = `http://127.0.0.1:${gateway.adminPort}`;
    const headers = { authorization: `Bearer ${adminToken}` };
    for (const fresh of [false, true, false]) {
      const readsBefore = credentialReads.length;
      if (fresh) clockOffset += MANUAL_REFRESH_MIN_AGE_MS;
      const suffix = fresh ? `&fresh=1&identity=${ultra}` : "";
      const response = await fetch(`${base}/limits?provider=gemini${suffix}`, { headers });
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).not.toContain("SYNTHETIC_FIXTURE");
      const limits = rowsOf(JSON.parse(body));
      if (fresh) {
        expect(limits).toHaveLength(1);
        expect(credentialReads.slice(readsBefore)).toEqual([ultra]);
      } else {
        expect(limits).toHaveLength(2);
        expect(login(limits, antigravity).windows).toMatchObject([{ usedPercent: 50 }]);
      }
      const ultraRow = login(limits, ultra);
      expect(ultraRow).toMatchObject({ status: "unavailable", quotaUnknown: true, error: GEMINI_ULTRA_QUOTA_UNKNOWN, windows: [] });
      expect(ultraRow).not.toHaveProperty("geminiUltra");
      for (const variant of ["full", "compact"] as const) {
        const html = card(variant, [ultraRow]);
        expect(html).toContain("Quota unknown");
        expect(html).toContain("No request through the gateway in this period.");
        expect(html).not.toMatch(/\d+(\.\d+)?%/);
      }
    }
    expect(upstreamAccounts.length).toBeGreaterThan(0);
    expect(new Set(upstreamAccounts)).toEqual(new Set([`Bearer ${antigravityToken}`]));
  } finally {
    try {
      await gateway?.stop();
    } finally {
      if (pod === undefined) delete Bun.env.KUBERNETES_SERVICE_HOST;
      else Bun.env.KUBERNETES_SERVICE_HOST = pod;
      clock.mockRestore();
    }
  }
});
