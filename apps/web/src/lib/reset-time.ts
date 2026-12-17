/**
 * Reset times for the limits page: Bangkok time (ICT) first, UK time (BST or GMT by date) alongside, with dates.
 * Same output as `formatLimitTimes` in `src/shared/limit-times.ts` (the web package cannot import from `src`).
 */

const ZONES = ["Asia/Bangkok", "Europe/London"];

/**
 * Normalize the short zone label from `Intl.DateTimeFormat`.
 * Newer ICU builds (for example Chrome 159) emit `"GMT+0"` for `Europe/London` in winter.
 */
export function normalizeZoneLabel(zone: string, rawLabel: string): string {
  if (zone === "Asia/Bangkok") return "ICT";
  if (zone === "Europe/London") {
    if (rawLabel === "GMT+0" || rawLabel === "UTC") return "GMT";
    if (rawLabel === "GMT+1") return "BST";
  }
  return rawLabel;
}

function inZone(ms: number, zone: string): string {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: zone, weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "short" }).formatToParts(new Date(ms));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
  const label = normalizeZoneLabel(zone, get("timeZoneName"));
  return `${get("hour")}:${get("minute")} ${label} ${get("weekday")} ${get("day")} ${get("month")}`;
}

/** "01:35 ICT Fri 20 Nov, 18:35 GMT Thu 19 Nov". */
export function formatResetTimes(ms: number, { roundUp = true } = {}): string {
  const displayMs = roundUp ? Math.ceil(ms / 60_000) * 60_000 : ms;
  return ZONES.map((z) => inZone(displayMs, z)).join(", ");
}
