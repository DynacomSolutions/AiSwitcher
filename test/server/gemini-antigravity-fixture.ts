/**
 * Synthetic gateway `GET /limits?provider=gemini` answers for the Antigravity (agy) account-window tests. The gateway row carries the
 * account-level windows `five-hour` and `seven-day`, read from `retrieveUserQuotaSummary`: the same windows that the gateway's hold and
 * reserve check use. The account has no per-model quota, so no row has `modelQuota`. Every name is synthetic.
 */
export const FIXTURE_NOW_MS = Date.parse("2026-12-07T00:00:00.000Z");

const windows = (five: number, week: number) => [
  { label: "five-hour", utilization: five, resetsAt: "2026-12-07T04:00:00.000Z", model: "Gemini" },
  { label: "seven-day", utilization: week, resetsAt: "2026-12-12T00:00:00.000Z", model: "Gemini" },
];

export const HEADROOM_ROW = {
  provider: "gemini", identity: "sample-headroom", poolMember: true, status: "live", capturedAt: "2026-12-06T23:59:00.000Z",
  windows: windows(12, 31.5),
};

/** The 5-hour window is full: the reading is rate-limited, the hold names the reset time. */
export const FULL_ROW = {
  provider: "gemini", identity: "sample-full", poolMember: true, status: "rate-limited", capturedAt: "2026-12-06T23:59:00.000Z",
  windows: windows(100, 60),
  holds: [{ kind: "quota", until: "2026-12-07T04:00:00.000Z", reason: "QUOTA_EXHAUSTED" }],
};

export const EXPIRED_ROW = {
  provider: "gemini", identity: "sample-expired", poolMember: true, status: "unavailable", windows: [], loginRevoked: true,
  error: "the Google login is dead: sign in again on the console Auth page", capturedAt: "2026-12-06T20:00:00.000Z",
};

/** The summary call failed for a login that is still signed in: an honest error row, never a zero. */
export const FAILED_ROW = {
  provider: "gemini", identity: "sample-failed", poolMember: true, status: "unavailable", windows: [],
  error: "Google refused the quota summary (HTTP 503)", capturedAt: "2026-12-06T23:58:00.000Z",
};

export const ALL_EXPIRED = { limits: [EXPIRED_ROW, { ...EXPIRED_ROW, identity: "sample-expired-2" }] };
export const FULL = { limits: [FULL_ROW] };
export const HEADROOM = { limits: [HEADROOM_ROW] };
export const READ_FAILURE = { limits: [FAILED_ROW] };
export const MIXED = { limits: [HEADROOM_ROW, FULL_ROW, EXPIRED_ROW, FAILED_ROW] };
