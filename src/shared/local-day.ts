/**
 * Local calendar days as `YYYY-MM-DD`. Never `toISOString().slice(0, 10)` for a local date: local midnight is the previous UTC day east
 * of UTC, and the next UTC day west of it at the end of the day.
 */

/** The local calendar day of `date`, as `YYYY-MM-DD`. */
export function localDay(date: Date): string {
  const pad = (n: number, width = 2): string => String(n).padStart(width, "0");
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** The first day of the local calendar month of `now`, as `YYYY-MM-DD`. */
export function localMonthStartDay(now: Date): string {
  return localDay(new Date(now.getFullYear(), now.getMonth(), 1));
}

/** The local calendar day after the one of `now`, as `YYYY-MM-DD`: the exclusive end of a "through today" Cost Explorer window. */
export function localNextDay(now: Date): string {
  return localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
}
