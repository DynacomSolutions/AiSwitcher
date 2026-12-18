import { describe, expect, test } from "bun:test";
import { formatLimitTimes, formatResetLabel, limitTimeZonesFromEnv, normalizeZoneLabel } from "../../src/shared/limit-times.ts";
import { formatResetTimes, normalizeZoneLabel as normalizeWebZoneLabel } from "../../apps/web/src/lib/reset-time.ts";
import { limitMessage } from "../../src/gateway/native-limit.ts";

const cases: Array<[string, string]> = [
  // Winter: London is on GMT. The reset crosses midnight in Bangkok.
  ["2026-11-19T18:35:52.000Z", "01:36 ICT Fri 20 Nov, 18:36 GMT Thu 19 Nov"],
  // Summer: London is on BST.
  ["2026-07-15T18:30:00.000Z", "01:30 ICT Thu 16 Jul, 19:30 BST Wed 15 Jul"],
  // Last Sunday of October 2026 (25 Oct): the clocks go back at 01:00 UTC.
  ["2026-10-25T00:30:00.000Z", "07:30 ICT Sun 25 Oct, 01:30 BST Sun 25 Oct"],
  ["2026-10-25T01:30:00.000Z", "08:30 ICT Sun 25 Oct, 01:30 GMT Sun 25 Oct"],
  // Last Sunday of March 2026 (29 Mar): the clocks go forward at 01:00 UTC.
  ["2026-03-29T00:30:00.000Z", "07:30 ICT Sun 29 Mar, 00:30 GMT Sun 29 Mar"],
  ["2026-03-29T01:30:00.000Z", "08:30 ICT Sun 29 Mar, 02:30 BST Sun 29 Mar"],
];

describe("limit times", () => {
  for (const [iso, expected] of cases) {
    test(`${iso} -> ${expected}`, () => {
      expect(formatLimitTimes(Date.parse(iso))).toBe(expected);
      expect(formatResetTimes(Date.parse(iso))).toBe(expected);
    });
  }

  test("zones come from AIS_GATEWAY_LIMIT_TIME_ZONES, bad names are dropped, empty gives the default", () => {
    expect(limitTimeZonesFromEnv({})).toEqual(["Asia/Bangkok", "Europe/London"]);
    expect(limitTimeZonesFromEnv({ AIS_GATEWAY_LIMIT_TIME_ZONES: "Europe/London, Nope/Zone" })).toEqual(["Europe/London"]);
    expect(limitTimeZonesFromEnv({ AIS_GATEWAY_LIMIT_TIME_ZONES: "Nope/Zone" })).toEqual(["Asia/Bangkok", "Europe/London"]);
    expect(formatLimitTimes(Date.parse("2026-07-15T18:30:00.000Z"), ["Europe/London"])).toBe("19:30 BST Wed 15 Jul");
  });

  test("the limit message keeps the T3 contract with local times in the bracket", () => {
    const sec = Date.parse("2026-11-19T18:35:52.000Z") / 1000;
    const msg = limitMessage("5-hour", sec, "OpenCode Go usage limit reached (5-hour, resets in 1h 55m)");
    expect(msg).toBe("You've hit your 5-hour limit (OpenCode Go usage limit reached (5-hour, resets in 1h 55m); resets 01:36 ICT Fri 20 Nov, 18:36 GMT Thu 19 Nov). Resets at 2026-11-19T18:35:52.000Z.");
    expect(msg).toMatch(/^You've hit your .* limit/);
    expect(msg).toMatch(/\bResets at (\d{4}-\d\d-\d\dT[\d:.]+Z)\.?\s*$/);
  });
});

describe("formatResetLabel (the resetsAt label of a limits window)", () => {
  test("shows ICT first and the UK time in brackets, whatever the server zone is", () => {
    const saved = process.env.TZ;
    try {
      for (const tz of ["UTC", "America/New_York"]) {
        process.env.TZ = tz;
        // The live console showed "Nov 29, 5:16 PM" for 17:16 UTC.
        expect(formatResetLabel(Date.parse("2026-11-29T17:16:00.000Z"))).toBe("00:16 ICT Mon 30 Nov (17:16 GMT Sun 29 Nov)");
        expect(formatResetLabel(Date.parse("2026-11-29T10:16:00.000Z"))).toBe("17:16 ICT Sun 29 Nov (10:16 GMT)");
        expect(formatResetLabel(Date.parse("2026-07-15T10:30:00.000Z"))).toBe("17:30 ICT Wed 15 Jul (11:30 BST)");
      }
    } finally {
      if (saved === undefined) delete process.env.TZ;
      else process.env.TZ = saved;
    }
  });

  test("a non-finite instant has no label and does not throw", () => {
    expect(formatResetLabel(Number.NaN)).toBeUndefined();
    expect(formatResetLabel(Number.POSITIVE_INFINITY)).toBeUndefined();
    expect(formatResetLabel(8.64e15 + 1)).toBeUndefined();
    expect(formatResetLabel(undefined)).toBeUndefined();
  });
});

describe("normalizeZoneLabel", () => {
  for (const [name, fn] of [
    ["src/shared/limit-times", normalizeZoneLabel],
    ["apps/web/src/lib/reset-time", normalizeWebZoneLabel],
  ] as const) {
    test(`${name} normalizes Europe/London offsets and keeps other zones unchanged`, () => {
      expect(fn("Europe/London", "GMT+0")).toBe("GMT");
      expect(fn("Europe/London", "UTC")).toBe("GMT");
      expect(fn("Europe/London", "GMT")).toBe("GMT");
      expect(fn("Europe/London", "GMT+1")).toBe("BST");
      expect(fn("Europe/London", "BST")).toBe("BST");
      expect(fn("Asia/Bangkok", "GMT+7")).toBe("ICT");
      expect(fn("Asia/Bangkok", "ICT")).toBe("ICT");
      expect(fn("America/New_York", "EST")).toBe("EST");
      expect(fn("Europe/Paris", "GMT+1")).toBe("GMT+1");
    });
  }
});
