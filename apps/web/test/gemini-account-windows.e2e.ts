import { describe, expect, spyOn, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { CredentialCache } from "../../../src/gateway/credentials.ts";
import { GEMINI_ULTRA_QUOTA_UNKNOWN } from "../../../src/gateway/gemini-quota.ts";
import { MemoryRefreshBackend } from "../../../src/gateway/refresh-guard.ts";
import { startGateway } from "../../../src/gateway/serve.ts";
import { MemoryGatewayStore } from "../../../src/gateway/store.ts";
import { mapGatewayLimits } from "../../../src/identities/gateway-limits-reader.ts";
import { ALL_EXPIRED, FULL, HEADROOM, MIXED, READ_FAILURE } from "../../../test/server/gemini-antigravity-fixture.ts";
import { ULTRA_NOW, ULTRA_SUBJECT, ompLimitsFixture, ompPayload, ompReport } from "../../../test/gateway/helpers/gemini-ultra-omp.ts";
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

describe("Google AI Ultra allowance from a limits refresh", () => {
  for (const variant of ["full", "compact"] as const) {
    test(`${variant}: shows the monthly allowance and ledger, including zero with an unknown reset`, async () => {
      const rig = await ompLimitsFixture();
      try {
        await rig.write(ompPayload(ompReport()));
        const html = card(variant, rowsOf(await (await rig.limits()).json()));
        expect(html).toContain("73.5% remaining");
        expect(html).toContain("30 Dec");
        expect(html).toContain("omp report");
        expect(html).toContain("Share of usage by model");
        expect(html).toContain("gemini-4-neon");
        expect(html).toContain("92.5%");
        expect(html).toContain("No request through the gateway in this period.");
        expect(html).not.toContain("Antigravity");
        expect(html).not.toContain("Quota unknown");
        expect(html).not.toContain("No quota windows reported.");
        rig.advance(60_000);
        await rig.write(ompPayload(ompReport(0, null)));
        const exhausted = card(variant, rowsOf(await (await rig.limits(true)).json()));
        expect(exhausted).toContain("0% remaining");
        expect(exhausted).toContain("Reset time unknown");
        expect(exhausted).not.toContain("Quota unknown");
      } finally {
        await rig.clean();
      }
    });
  }
});

test("the cluster gateway refuses uploaded quota and both account layouts keep quota unknown", async () => {
  const identity = "sample-ultra";
  const adminToken = "SYNTHETIC_FIXTURE_cluster_gateway_admin";
  const creds = new CredentialCache({ resolveConfigDir: async () => undefined });
  const subjectLookup = spyOn(creds, "geminiUltraSubject").mockResolvedValue(ULTRA_SUBJECT);
  const usage = {
    status: "unavailable" as const, capturedAt: new Date(ULTRA_NOW).toISOString(), windows: [],
    quotaUnknown: true, error: GEMINI_ULTRA_QUOTA_UNKNOWN,
  };
  const store = new MemoryGatewayStore();
  const pod = Bun.env.KUBERNETES_SERVICE_HOST;
  const omp = Bun.env.AIS_GATEWAY_HOST_OMP_ULTRA;
  Bun.env.KUBERNETES_SERVICE_HOST = "kubernetes.test";
  Bun.env.AIS_GATEWAY_HOST_OMP_ULTRA = "1";
  let gateway: Awaited<ReturnType<typeof startGateway>> | undefined;
  try {
    gateway = await startGateway({ port: 0, adminPort: 0, databaseUrl: "postgres://unused", adminToken, handleSignals: false }, {
      host: "127.0.0.1",
      noHeartbeat: true,
      openStore: () => store,
      migrate: async () => undefined,
      refreshBackend: new MemoryRefreshBackend(),
      creds,
      canonical: async (_provider, name) => name,
      identityState: async () => "ok",
      poolMembers: async (provider) => provider === "gemini" ? [identity] : [],
      usageFor: async () => usage,
      fetchUsage: async () => usage,
      keepAliveAccounts: async () => [],
      otel: null,
      drain: { settleQuietMs: 30, settleMaxMs: 300 },
    });
    const base = `http://127.0.0.1:${gateway.adminPort}`;
    const headers = { authorization: `Bearer ${adminToken}`, "content-type": "application/json" };
    const upload = await fetch(`${base}/limits/gemini/${identity}/ultra-report`, {
      method: "PUT", headers,
      body: JSON.stringify({ subject: ULTRA_SUBJECT, usage: { capturedAt: ULTRA_NOW, remainingPercent: 73.5 } }),
    });
    expect(upload.status).toBe(404);
    for (const suffix of ["", "&fresh=1"]) {
      const response = await fetch(`${base}/limits?provider=gemini${suffix}`, { headers });
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).not.toContain(ULTRA_SUBJECT);
      const limits = rowsOf(JSON.parse(body));
      expect(limits).toHaveLength(1);
      expect(limits[0]).not.toHaveProperty("geminiUltra");
      for (const variant of ["full", "compact"] as const) {
        const html = card(variant, limits);
        expect(html).toContain("Quota unknown");
        expect(html).not.toMatch(/\d+(\.\d+)?%/);
      }
    }
    expect(subjectLookup).not.toHaveBeenCalled();
  } finally {
    try {
      await gateway?.stop();
    } finally {
      if (pod === undefined) delete Bun.env.KUBERNETES_SERVICE_HOST;
      else Bun.env.KUBERNETES_SERVICE_HOST = pod;
      if (omp === undefined) delete Bun.env.AIS_GATEWAY_HOST_OMP_ULTRA;
      else Bun.env.AIS_GATEWAY_HOST_OMP_ULTRA = omp;
      subjectLookup.mockRestore();
    }
  }
});
