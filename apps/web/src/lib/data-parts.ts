/** Pure parts of the shared data components, kept apart so tests can import them. */

export interface BoundaryQuery<T> {
  data: T | undefined;
  isPending: boolean;
  isFetching: boolean;
  isError: boolean;
  error: unknown;
}

/** The four states of a query region. */
export type BoundaryState = "skeleton" | "data" | "updating" | "error";

/** Pure: which of the four states a query is in. Error with data keeps the data. */
export function boundaryState(query: Pick<BoundaryQuery<unknown>, "data" | "isPending" | "isFetching" | "isError">): BoundaryState {
  if (query.data === undefined) return query.isError ? "error" : "skeleton";
  if (query.isError) return "error";
  return query.isFetching && !query.isPending ? "updating" : "data";
}

/** Whole percentages of the segments. They add up to 100 when the total is above zero (largest remainder). */
export function segmentPercents(values: readonly number[]): number[] {
  const safe = values.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const total = safe.reduce((a, b) => a + b, 0);
  if (total === 0) return safe.map(() => 0);
  const exact = safe.map((v) => (v / total) * 100);
  const floors = exact.map(Math.floor);
  let left = 100 - floors.reduce((a, b) => a + b, 0);
  const order = exact.map((v, i) => ({ i, r: v - Math.floor(v) })).sort((a, b) => b.r - a.r);
  for (const { i } of order) {
    if (left <= 0) break;
    if (safe[i]! > 0) {
      floors[i]! += 1;
      left -= 1;
    }
  }
  return floors;
}

export interface MultiOption {
  value: string;
  label: string;
}

/** The text on the trigger for a selection. */
export function selectionSummary(options: readonly MultiOption[], selected: readonly string[], allLabel = "All"): string {
  if (selected.length === 0) return allLabel;
  if (selected.length === 1) return options.find((o) => o.value === selected[0])?.label ?? selected[0]!;
  return `${selected.length} selected`;
}
