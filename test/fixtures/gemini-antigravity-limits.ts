/**
 * Synthetic gateway `GET /limits?provider=gemini` answer for the Antigravity (agy) quota tests. The gateway row carries BOTH the
 * aggregate Gemini web windows (`five-hour`, `seven-day`: the figures of the Gemini web usage page) and the per-model Antigravity quota
 * (`modelQuota`). The web figures are 3% and 4% on purpose: they must never show as Gemini usage. Every name is synthetic.
 */
export const FIXTURE_NOW_MS = Date.parse("2026-12-07T00:00:00.000Z");
export const WEB_FIVE_HOUR_PERCENT = 3;
export const WEB_WEEKLY_PERCENT = 4;

const webWindows = [
  { label: "five-hour", utilization: WEB_FIVE_HOUR_PERCENT, resetsAt: "2026-12-07T04:00:00.000Z", model: "Gemini" },
  { label: "seven-day", utilization: WEB_WEEKLY_PERCENT, resetsAt: "2026-12-12T00:00:00.000Z", model: "Gemini" },
];

export const HEADROOM_ROW = {
  provider: "gemini", identity: "sample-headroom", poolMember: true, status: "live", capturedAt: "2026-12-06T23:59:00.000Z",
  windows: webWindows,
  modelQuota: [
    { model: "gemini-4-sonar", utilization: 31.5, resetsAt: "2026-12-07T05:00:00.000Z" },
    { model: "gemini-4-neon", utilization: 12, resetsAt: "2026-12-07T03:00:00.000Z" },
  ],
};

export const HELD_ROW = {
  provider: "gemini", identity: "sample-held", poolMember: true, status: "live", capturedAt: "2026-12-06T23:59:00.000Z",
  windows: webWindows,
  modelQuota: [
    { model: "gemini-4-neon", utilization: 100, resetsAt: "2026-12-07T06:00:00.000Z" },
    { model: "gemini-4-sonar", utilization: 40, resetsAt: "2026-12-07T05:00:00.000Z" },
  ],
  holds: [{ kind: "quota", until: "2026-12-07T06:00:00.000Z", reason: "QUOTA_EXHAUSTED", model: "gemini-4-neon" }],
};

export const EXPIRED_ROW = {
  provider: "gemini", identity: "sample-expired", poolMember: true, status: "unavailable", windows: [], loginRevoked: true,
  error: "the Google login is dead: sign in again on the console Auth page", capturedAt: "2026-12-06T20:00:00.000Z",
};

/** A login whose reading has only the web windows (the model list could not be read): honest unavailable, never the web figures. */
export const WEB_ONLY_ROW = {
  provider: "gemini", identity: "sample-web-only", poolMember: true, status: "live", capturedAt: "2026-12-06T23:59:00.000Z",
  windows: webWindows,
};

export const ALL_EXPIRED = { limits: [EXPIRED_ROW, { ...EXPIRED_ROW, identity: "sample-expired-2" }] };
export const RATE_LIMITED = { limits: [HELD_ROW] };
export const HEADROOM = { limits: [HEADROOM_ROW] };
export const MIXED = { limits: [HEADROOM_ROW, HELD_ROW, EXPIRED_ROW, WEB_ONLY_ROW] };
