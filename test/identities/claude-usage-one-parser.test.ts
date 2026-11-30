import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { windowsFromUsageBody } from "../../src/cli/limits/claude-limits.ts";
import { fetchMemberUsage, parseUsageBody, redactUsageBody, usageWindowsFromBody } from "../../src/identities/claude-usage-api.ts";

const WEEK = "2026-12-02T19:00:00.000Z";
const SESSION = "2026-11-30T06:01:00.000Z";

function setup() {
  const root = mkdtempSync(join(tmpdir(), "ais-one-parser-"));
  const configDir = join(root, "acct");
  mkdirSync(configDir, { recursive: true });
  writeFileSync(join(configDir, ".credentials.json"), JSON.stringify({ claudeAiOauth: { accessToken: "access-SYNTHETIC_FIXTURE", refreshToken: "refresh-SYNTHETIC_FIXTURE", expiresAt: Date.now() + 3600_000, scopes: ["x"], subscriptionType: "max" } }));
  return { identity: { name: "acct", label: "Acct", configDir }, cacheDir: join(root, "cache"), claudeRegistryPath: join(root, "identities.json") };
}

/** Reads one body twice: the direct read, then the saved copy the gateway serves for the next 60 seconds. */
async function bothReads(body: unknown) {
  const { identity, cacheDir, claudeRegistryPath } = setup();
  let usageCalls = 0;
  const fetchImpl = (async (url: unknown) => {
    if (String(url).endsWith("/api/oauth/profile")) return new Response("{}", { status: 500 });
    usageCalls++;
    return Response.json(body);
  }) as unknown as typeof fetch;
  const now = Date.parse("2026-11-30T05:00:00.000Z");
  const base = { fetchImpl, cacheDir, claudeRegistryPath, noRefresh: true };
  const direct = await fetchMemberUsage(identity, { ...base, now: () => now, fresh: true });
  const saved = await fetchMemberUsage(identity, { ...base, now: () => now + 10_000 });
  expect(usageCalls).toBe(1); // the second read came from the saved copy
  const pick = (u: Awaited<ReturnType<typeof fetchMemberUsage>>) => ({ fiveHour: u.fiveHour, sevenDay: u.sevenDay, scoped: u.scoped });
  return { direct: pick(direct), saved: pick(saved), directFull: direct, savedFull: saved, cacheDir };
}

const scopedFable = (percent: number) => ({ kind: "weekly_scoped", group: "weekly", percent, resets_at: WEEK, scope: { model: { id: null, display_name: "Fable" }, surface: null } });

describe("one parser for the direct read and the saved copy", () => {
  test("top-level and limits[] disagree: both reads give the top-level week, and Fable stays", async () => {
    const body = {
      five_hour: null,
      seven_day: { utilization: 71, resets_at: WEEK },
      limits: [{ kind: "weekly_all", group: "weekly", percent: 100, resets_at: WEEK, scope: null }, scopedFable(34)],
    };
    const { direct, saved } = await bothReads(body);
    expect(direct.sevenDay?.utilization).toBe(71);
    expect(saved).toEqual(direct);
    expect(saved.scoped).toEqual([{ model: "Fable", utilization: 34, resetsAt: WEEK }]);
    // The host window list (`ais limits`) follows the same rule.
    expect(windowsFromUsageBody(body).map((w) => [w.label, w.usedPercent])).toEqual([["week (all)", 71], ["week (Fable)", 34]]);
  });

  test("five_hour present and no session entry in limits[]: both reads keep the session window", async () => {
    const body = {
      five_hour: { utilization: 80, resets_at: SESSION },
      seven_day: { utilization: 71, resets_at: WEEK },
      limits: [{ kind: "weekly_all", group: "weekly", percent: 71, resets_at: WEEK, scope: null }],
    };
    const { direct, saved } = await bothReads(body);
    expect(direct.fiveHour?.utilization).toBe(80);
    expect(saved).toEqual(direct);
    expect(windowsFromUsageBody(body).map((w) => [w.label, w.usedPercent])).toEqual([["session (5h)", 80], ["week (all)", 71]]);
  });

  test("five_hour null and no session entry: neither read has a session window", async () => {
    const body = { five_hour: null, seven_day: { utilization: 71, resets_at: WEEK }, limits: [{ kind: "weekly_all", percent: 71, resets_at: WEEK }] };
    const { direct, saved } = await bothReads(body);
    expect(direct.fiveHour).toBeUndefined();
    expect(saved).toEqual(direct);
    expect(windowsFromUsageBody(body).some((w) => w.category === "session")).toBe(false);
  });

  test("limits[] fills a window the top level lacks, in both reads", async () => {
    const body = { five_hour: null, seven_day: null, limits: [{ kind: "session", percent: 30, resets_at: SESSION }, { kind: "weekly_all", percent: 12, resets_at: WEEK }] };
    const { direct, saved } = await bothReads(body);
    expect([direct.fiveHour?.utilization, direct.sevenDay?.utilization]).toEqual([30, 12]);
    expect(saved).toEqual(direct);
  });

  test("a figure above 100 clamps in both reads", async () => {
    const { direct, saved } = await bothReads({ five_hour: null, seven_day: { utilization: 130, resets_at: WEEK } });
    expect(direct.sevenDay?.utilization).toBe(100);
    expect(saved).toEqual(direct);
  });

  test("windowsFromUsageBody and parseUsageBody agree on every window of a mixed body", () => {
    const body = { five_hour: { utilization: 5, resets_at: SESSION }, seven_day: { utilization: 6, resets_at: WEEK }, seven_day_sonnet: { utilization: 7, resets_at: WEEK }, limits: [scopedFable(8), { kind: "monthly_x", percent: 9 }] };
    const parsed = usageWindowsFromBody(body);
    expect(parseUsageBody(body).sevenDay).toEqual(parsed.sevenDay);
    expect(windowsFromUsageBody(body).map((w) => [w.label, w.usedPercent])).toEqual([["session (5h)", 5], ["week (all)", 6], ["week (Fable)", 8], ["week (sonnet)", 7], ["monthly_x", 9]]);
  });
});

// Synthetic values, each with its own marker. They are shaped like real identifiers and secrets on purpose.
const JWT = ["eyJ", "SYNTHETIC_FIXTURE_header", ".", "SYNTHETIC_FIXTURE_payload", ".", "SYNTHETIC_FIXTURE_sig"].join("");
const SK_KEY = ["sk", "-ant-", "SYNTHETIC_FIXTURE-abcdef0123456789"].join("");
const EMAIL = "SYNTHETIC_FIXTURE-person@example.com";
const OPAQUE = "SYNTHETIC_FIXTURE0123456789abcdefABCDEF";
const UUID = "00000000-0000-4000-8000-000000000000";
const rawBody = () => ({
  five_hour: null,
  seven_day: { utilization: 71, resets_at: WEEK },
  account_uuid: UUID,
  organization: { id: "org-SYNTHETIC_FIXTURE", name: "Org SYNTHETIC_FIXTURE", uuid: UUID },
  limits: [{ kind: "weekly_all", percent: 71, resets_at: WEEK, scope: { model: { id: "model-SYNTHETIC_FIXTURE", display_name: "Fable" }, surface: null } }],
  extra_usage: { is_enabled: false, disabled_reason: "seat_type_not_eligible" },
  cedar_ember: {
    eligible: true, next_grant_id: "grant-SYNTHETIC_FIXTURE-2", exhausted: [],
    grants: [{ id: "grant-SYNTHETIC_FIXTURE-1", label: "full-reset-2611", resets_left: 1, ends_at: WEEK }],
  },
  note: `contact ${EMAIL}`,
  stray: { bearer: `Bearer ${OPAQUE}`, jwt: JWT, key: SK_KEY, other: OPAQUE, deep: [{ value: SK_KEY }] },
});

describe("redactUsageBody", () => {
  test("removes ids, tokens and emails and keeps the figures", () => {
    const redacted = redactUsageBody(rawBody()) as Record<string, any>;
    const text = JSON.stringify(redacted);
    for (const secret of [JWT, SK_KEY, EMAIL, OPAQUE, UUID, "grant-SYNTHETIC_FIXTURE", "org-SYNTHETIC_FIXTURE", "model-SYNTHETIC_FIXTURE"]) expect(text).not.toContain(secret);
    expect(text).not.toContain("SYNTHETIC_FIXTURE-person");
    expect(redacted.account_uuid).toBe("REDACTED");
    expect(redacted.organization.id).toBe("REDACTED");
    expect(redacted.cedar_ember.next_grant_id).toBe("REDACTED");
    expect(redacted.cedar_ember.grants[0].id).toBe("REDACTED");
    expect(redacted.note).toBe("REDACTED");
    expect(redacted.stray.jwt).toBe("REDACTED");
    expect(redacted.stray.deep[0].value).toBe("REDACTED");
    // Figures, times, kinds, labels and the missing session window stay as the provider sent them.
    expect(redacted.five_hour).toBeNull();
    expect(redacted.seven_day).toEqual({ utilization: 71, resets_at: WEEK });
    expect(redacted.limits[0].kind).toBe("weekly_all");
    expect(redacted.limits[0].scope.model.display_name).toBe("Fable");
    expect(redacted.cedar_ember.grants[0].label).toBe("full-reset-2611");
    expect(redacted.extra_usage.disabled_reason).toBe("seat_type_not_eligible");
  });

  test("a secret used as a key name is redacted too, and a body that is no object or is too large is dropped", () => {
    expect(JSON.stringify(redactUsageBody({ [SK_KEY]: 1, [EMAIL]: 2 }))).not.toMatch(/SYNTHETIC_FIXTURE/);
    expect(redactUsageBody("text")).toBeUndefined();
    expect(redactUsageBody(null)).toBeUndefined();
    expect(redactUsageBody({ big: "x".repeat(40_000) })).toBeUndefined();
  });

  test("redaction is stable: a second pass changes nothing", () => {
    const once = redactUsageBody(rawBody());
    expect(redactUsageBody(once)).toEqual(once);
  });
});

describe("the stored raw body", () => {
  test("the direct read stores the redacted body and every later read returns it, from the saved copy too", async () => {
    const { directFull, savedFull, cacheDir } = await bothReads(rawBody());
    for (const read of [directFull, savedFull]) {
      expect(JSON.stringify(read.providerBody)).not.toMatch(/SYNTHETIC_FIXTURE/);
      expect((read.providerBody as { seven_day: unknown }).seven_day).toEqual({ utilization: 71, resets_at: WEEK });
      expect(read.providerBodyAt).toBe("2026-11-30T05:00:00.000Z");
    }
    // The file on disk holds no secret either.
    const file = readFileSync(join(cacheDir, "claude-usage-body", "acct.json"), "utf8");
    expect(file).not.toMatch(/SYNTHETIC_FIXTURE/);
    expect(file).not.toContain("example.com");
    expect(file).not.toContain(UUID);
  });

  test("a stored file that holds a secret (written by another version) is redacted again on read", async () => {
    const { identity, cacheDir, claudeRegistryPath } = setup();
    mkdirSync(join(cacheDir, "claude-usage-body"), { recursive: true });
    writeFileSync(join(cacheDir, "claude-usage-body", "acct.json"), JSON.stringify({ at: "2026-11-30T04:00:00.000Z", body: rawBody() }));
    const fetchImpl = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
    const usage = await fetchMemberUsage(identity, { fetchImpl, cacheDir, claudeRegistryPath, noRefresh: true, fresh: true });
    expect(usage.providerBodyAt).toBe("2026-11-30T04:00:00.000Z");
    expect(JSON.stringify(usage.providerBody)).not.toMatch(/SYNTHETIC_FIXTURE|example\.com/);
  });
});
