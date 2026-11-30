import { describe, expect, test } from "bun:test";
import { poolResetView, type PoolResetViewInput } from "../src/lib/pool-reset-view.ts";
import type { PoolResetReview } from "../src/types/api.ts";

const review = (availability: PoolResetReview["availability"]): PoolResetReview => ({
  tool: "zai", pool: "agent-pool", observedAt: 1_000, percent: 92, complete: true, members: ["synthetic-a"], availability,
});
const input = (over: Partial<PoolResetViewInput> = {}): PoolResetViewInput => ({
  requested: false, review: review("available"), fetching: false, failed: false, acting: false, ...over,
});

describe("pool page reset view", () => {
  test("shows the review button and opens the dialog only when a reset is available", () => {
    expect(poolResetView(input())).toEqual({ canReview: true, dialogOpen: false, dropParam: false, note: undefined });
    expect(poolResetView(input({ requested: true }))).toMatchObject({ canReview: true, dialogOpen: true, dropParam: false });
  });

  test.each(["unsupported", "no_credit", "below_threshold"] as const)("hides the button for %s and drops ?reset=1", (availability) => {
    expect(poolResetView(input({ review: review(availability) }))).toEqual({
      canReview: false, dialogOpen: false, dropParam: false, note: "No reset is available for this pool.",
    });
    expect(poolResetView(input({ review: review(availability), requested: true }))).toEqual({
      canReview: false, dialogOpen: false, dropParam: true, note: "No reset is available for this pool.",
    });
  });

  test("says so honestly when the gateway cannot verify credits", () => {
    const view = poolResetView(input({ review: review("unavailable"), requested: true }));
    expect(view).toMatchObject({ canReview: false, dialogOpen: false, dropParam: true });
    expect(view.note).toBe("The gateway could not verify current usage or reset credits.");
  });

  test("loading and error never claim that no reset exists and keep the param", () => {
    const loading = poolResetView(input({ review: undefined, requested: true, fetching: true }));
    expect(loading).toEqual({ canReview: false, dialogOpen: false, dropParam: false, note: undefined });
    const failed = poolResetView(input({ review: undefined, requested: true, failed: true }));
    expect(failed).toEqual({ canReview: false, dialogOpen: false, dropParam: false, note: undefined });
    const stale = poolResetView(input({ review: review("no_credit"), requested: true, fetching: true }));
    expect(stale).toMatchObject({ dropParam: false, note: undefined });
  });

  test("keeps the dialog open while a confirmation runs or has an answer", () => {
    const view = poolResetView(input({ review: review("no_credit"), requested: true, acting: true }));
    expect(view).toMatchObject({ dialogOpen: true, dropParam: false });
  });
});
