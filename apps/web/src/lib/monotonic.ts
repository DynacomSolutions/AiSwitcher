export type TimestampValue = string | number | null | undefined;

/** Parse an ISO timestamp or epoch milliseconds value; returns NaN when absent or invalid. */
export function parseTimestampMs(value: TimestampValue): number {
  if (typeof value === "number") return Number.isFinite(value) ? value : Number.NaN;
  if (typeof value === "string") return value.trim() === "" ? Number.NaN : Date.parse(value);
  return Number.NaN;
}

/** Return the fresher of two timestamp strings; prefers `incoming` on equal or unparseable values. */
export function fresherTimestamp(current: string, incoming: string): string {
  const oldMs = parseTimestampMs(current);
  const newMs = parseTimestampMs(incoming);
  if (Number.isFinite(oldMs) && (!Number.isFinite(newMs) || newMs < oldMs)) return current;
  return incoming;
}

/**
 * Keep `current` when `incoming` carries a strictly older timestamp, or when `current` has a valid
 * timestamp and `incoming` has none. Accepts equal or newer timestamps.
 */
export function keepNewerByTimestamp<T>(
  current: T | undefined,
  incoming: T,
  getTimestamp: (value: T) => TimestampValue,
): T {
  if (current === undefined) return incoming;
  const oldMs = parseTimestampMs(getTimestamp(current));
  const newMs = parseTimestampMs(getTimestamp(incoming));
  if (Number.isFinite(oldMs) && (!Number.isFinite(newMs) || newMs < oldMs)) return current;
  return incoming;
}
