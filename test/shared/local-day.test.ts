import { describe, expect, test } from "bun:test";
import { withTz } from "../support/with-tz.ts";
import { localDay, localMonthStartDay, localNextDay } from "../../src/shared/local-day.ts";

describe("local day helpers", () => {
  test("the zone really changes the local date fields (guards the other time zone tests)", () => {
    const instant = "2026-08-31T20:00:00Z";
    expect(withTz("Asia/Bangkok", () => new Date(instant).getDate())).toBe(1);
    expect(withTz("America/New_York", () => new Date(instant).getDate())).toBe(31);
  });

  test.each(["UTC", "Asia/Bangkok", "America/New_York", "Pacific/Kiritimati", "Pacific/Pago_Pago"])("%s: the day is the local calendar day, with month and year edges", (tz) => {
    withTz(tz, () => {
      expect(localDay(new Date(2026, 8, 1, 0, 0, 0))).toBe("2026-09-01");
      expect(localDay(new Date(2026, 8, 30, 23, 59, 59))).toBe("2026-09-30");
      expect(localMonthStartDay(new Date(2026, 8, 1, 0, 0, 0))).toBe("2026-09-01");
      expect(localMonthStartDay(new Date(2026, 8, 30, 23, 59, 59))).toBe("2026-09-01");
      expect(localMonthStartDay(new Date(2026, 0, 1, 0, 0, 0))).toBe("2026-01-01");
      expect(localNextDay(new Date(2026, 8, 10, 12, 0, 0))).toBe("2026-09-11");
      expect(localNextDay(new Date(2026, 8, 30, 23, 59, 59))).toBe("2026-10-01");
      expect(localNextDay(new Date(2026, 11, 31, 0, 0, 0))).toBe("2027-01-01");
      expect(localNextDay(new Date(2026, 11, 31, 23, 59, 59))).toBe("2027-01-01");
      expect(localNextDay(new Date(2028, 1, 28, 12, 0, 0))).toBe("2028-02-29");
    });
  });
});
