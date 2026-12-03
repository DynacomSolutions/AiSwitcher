import type { PoolResetReview } from "@/types/api";

export interface PoolResetViewInput {
  /** `?reset=1` is in the URL. */
  requested: boolean;
  review: PoolResetReview | undefined;
  /** The review request is running. */
  fetching: boolean;
  failed: boolean;
  /** A reset confirmation is running or has an answer to show. */
  acting: boolean;
}

export interface PoolResetView {
  /** The "Review reset" button shows only when the gateway offers a reset. */
  canReview: boolean;
  /** The review dialog is open. */
  dialogOpen: boolean;
  /** `?reset=1` points at a pool with no reset: drop it from the URL. */
  dropParam: boolean;
  /** The line for a check that could not verify usage or credits. Undefined for a pool with no reset, while loading, on error or with a reset. */
  note: string | undefined;
}

const UNVERIFIED = "The gateway could not verify current usage or reset credits.";

/** What the pool page shows, derived from the review answer alone. */
export function poolResetView({ requested, review, fetching, failed, acting }: PoolResetViewInput): PoolResetView {
  const available = review?.availability === "available";
  const settled = review !== undefined && !fetching && !failed;
  return {
    canReview: available,
    dialogOpen: requested && (available || acting),
    dropParam: requested && settled && !available && !acting,
    // Owner rule: no line for a reset that is not there. Only a failed check is told (the honest row).
    note: settled && review.availability === "unavailable" ? UNVERIFIED : undefined,
  };
}
