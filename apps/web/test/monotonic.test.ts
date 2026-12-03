import { describe, expect, test } from "bun:test";
import { fresherTimestamp, keepNewerByTimestamp, parseTimestampMs } from "../src/lib/monotonic.ts";
import type {
  GatewaySessionsResponse,
  PricingResponse,
  ProcessesResponse,
  SpendGuardResponse,
  UsageProjectsResponse,
  UsageResponse,
} from "../src/types/api.ts";

const iso = (seconds: number) => new Date(seconds * 1_000).toISOString();

describe("monotonic timestamp helpers", () => {
  test("parseTimestampMs parses ISO strings and finite numbers and rejects invalid values", () => {
    expect(parseTimestampMs("2026-12-03T10:00:00.000Z")).toBe(Date.parse("2026-12-03T10:00:00.000Z"));
    expect(parseTimestampMs(1_700_000_000_000)).toBe(1_700_000_000_000);
    expect(Number.isNaN(parseTimestampMs(undefined))).toBe(true);
    expect(Number.isNaN(parseTimestampMs(null))).toBe(true);
    expect(Number.isNaN(parseTimestampMs(""))).toBe(true);
    expect(Number.isNaN(parseTimestampMs("not-a-date"))).toBe(true);
    expect(Number.isNaN(parseTimestampMs(Number.NaN))).toBe(true);
    expect(Number.isNaN(parseTimestampMs(Number.POSITIVE_INFINITY))).toBe(true);
  });

  test("fresherTimestamp keeps the newer ISO string and never regresses to older or invalid values", () => {
    expect(fresherTimestamp(iso(200), iso(100))).toBe(iso(200));
    expect(fresherTimestamp(iso(200), "invalid")).toBe(iso(200));
    expect(fresherTimestamp(iso(200), iso(200))).toBe(iso(200));
    expect(fresherTimestamp(iso(200), iso(300))).toBe(iso(300));
    expect(fresherTimestamp("invalid", iso(100))).toBe(iso(100));
  });

  test("keepNewerByTimestamp preserves fresher UsageResponse and accepts equal or newer responses", () => {
    const newer: UsageResponse = { results: [], generatedAt: iso(200) };
    const older: UsageResponse = { results: [], generatedAt: iso(100), stale: true };
    const equal: UsageResponse = { results: [], generatedAt: iso(200), cached: true };
    const newest: UsageResponse = { results: [], generatedAt: iso(300) };

    expect(keepNewerByTimestamp(undefined, newer, (d) => d.generatedAt)).toBe(newer);
    expect(keepNewerByTimestamp(newer, older, (d) => d.generatedAt)).toBe(newer);
    expect(keepNewerByTimestamp(newer, equal, (d) => d.generatedAt)).toBe(equal);
    expect(keepNewerByTimestamp(newer, newest, (d) => d.generatedAt)).toBe(newest);
  });

  test("keepNewerByTimestamp keeps current when current is dated and incoming has no valid timestamp", () => {
    const dated: UsageProjectsResponse = { rows: [], generatedAt: iso(200), complete: true };
    const undated: UsageProjectsResponse = { rows: [], pending: true };

    expect(keepNewerByTimestamp(dated, undated, (d) => d.generatedAt)).toBe(dated);
    expect(keepNewerByTimestamp(undated, dated, (d) => d.generatedAt)).toBe(dated);
  });

  test("keepNewerByTimestamp protects processes, gateway sessions, pricing and spend guard responses", () => {
    const procNew: ProcessesResponse = {
      processes: [],
      scannedAt: iso(200),
      gateway: { source: "gateway-sessions", rule: "", windowMinutes: 10, total: 1, noSessionId: 0, groups: [], truncated: false, error: null, asOf: iso(200) },
    };
    const procOld: ProcessesResponse = { ...procNew, scannedAt: iso(150) };
    expect(keepNewerByTimestamp(procNew, procOld, (d) => d.scannedAt)).toBe(procNew);

    const sessionsNew: GatewaySessionsResponse = {
      sessions: [],
      total: 2,
      activeCount: 1,
      truncated: false,
      days: 7,
      rule: "",
      error: null,
      asOf: iso(200),
    };
    const sessionsOld: GatewaySessionsResponse = { ...sessionsNew, total: 1, asOf: iso(100) };
    expect(keepNewerByTimestamp(sessionsNew, sessionsOld, (d) => d.asOf)).toBe(sessionsNew);

    const pricingNew: PricingResponse = {
      fetchedAt: iso(200),
      litellmUrl: "https://example.invalid/prices.json",
      litellmCount: 10,
      fallbackCount: 0,
      aliasCount: 0,
      unpricedCount: 0,
      providers: [],
      usageAvailable: true,
      models: [],
    };
    const pricingNull: PricingResponse = { ...pricingNew, fetchedAt: null };
    expect(keepNewerByTimestamp(pricingNew, pricingNull, (d) => d.fetchedAt)).toBe(pricingNew);
    expect(keepNewerByTimestamp(pricingNull, pricingNew, (d) => d.fetchedAt)).toBe(pricingNew);

    const guardNew: SpendGuardResponse = {
      ok: true,
      running: true,
      config: { intervalS: 60, killGraceS: 10, mode: "warn" },
      lastCycleAt: iso(200),
      lastError: null,
      accounts: [],
      recentKills: [],
    };
    const guardOld: SpendGuardResponse = { ...guardNew, lastCycleAt: iso(180) };
    expect(keepNewerByTimestamp(guardNew, guardOld, (d) => d.lastCycleAt)).toBe(guardNew);
  });

  test("keepNewerByTimestamp supports numeric epoch timestamps", () => {
    const current = { ts: 2_000, value: "fresh" };
    const older = { ts: 1_000, value: "stale" };
    const newer = { ts: 3_000, value: "newest" };

    expect(keepNewerByTimestamp(current, older, (d) => d.ts)).toBe(current);
    expect(keepNewerByTimestamp(current, newer, (d) => d.ts)).toBe(newer);
  });
});
