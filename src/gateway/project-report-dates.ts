import { addDays, dayInZone } from "./tools-rollup.ts";

/** Both the console report and its session drilldown use inclusive days. */
export const PROJECT_REPORT_MAX_DAYS = 367;

export function projectReportDates(zone: string, now = new Date()): { from: string; to: string } {
  const to = dayInZone(now, zone);
  return { from: addDays(to, 1 - PROJECT_REPORT_MAX_DAYS), to };
}

export function validProjectReportDates(from: string, to: string): boolean {
  const day = (value: string) => /^\d{4}-\d{2}-\d{2}$/u.test(value) && value >= "0001-01-01" && value < "9999-12-31"
    && Number.isFinite(Date.parse(value)) && addDays(value, 0) === value;
  return day(from) && day(to) && from <= to && (Date.parse(to) - Date.parse(from)) / 86_400_000 < PROJECT_REPORT_MAX_DAYS;
}
