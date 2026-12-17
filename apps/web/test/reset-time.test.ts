import { describe, expect, test } from "bun:test";
import { formatResetTimes, normalizeZoneLabel } from "../src/lib/reset-time.ts";

describe("reset-time", () => {
  test("normalizes Europe/London short zone labels across ICU versions", () => {
    expect(normalizeZoneLabel("Europe/London", "GMT+0")).toBe("GMT");
    expect(normalizeZoneLabel("Europe/London", "UTC")).toBe("GMT");
    expect(normalizeZoneLabel("Europe/London", "GMT")).toBe("GMT");
    expect(normalizeZoneLabel("Europe/London", "GMT+1")).toBe("BST");
    expect(normalizeZoneLabel("Europe/London", "BST")).toBe("BST");
  });

  test("keeps Asia/Bangkok as ICT and passes other zones through unchanged", () => {
    expect(normalizeZoneLabel("Asia/Bangkok", "GMT+7")).toBe("ICT");
    expect(normalizeZoneLabel("Asia/Bangkok", "ICT")).toBe("ICT");
    expect(normalizeZoneLabel("America/New_York", "EST")).toBe("EST");
    expect(normalizeZoneLabel("Europe/Paris", "GMT+1")).toBe("GMT+1");
  });

  test("formats winter and summer reset times with ICT and GMT/BST", () => {
    expect(formatResetTimes(Date.parse("2026-12-30T17:08:00.000Z"))).toBe("00:08 ICT Thu 31 Dec, 17:08 GMT Wed 30 Dec");
    expect(formatResetTimes(Date.parse("2026-07-15T18:30:00.000Z"))).toBe("01:30 ICT Thu 16 Jul, 19:30 BST Wed 15 Jul");
  });
});
