import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { windowsFromUsageBody } from "../../src/cli/limits/claude-limits.ts";
import { fetchMemberUsage, parseUsageBody, redactUsageBody, usageWindowsFromBody } from "../../src/identities/claude-usage-api.ts";

const WEEK = "2026-12-02T19:00:00.000Z";
const SESSION = "2026-11-30T06:01:00.000Z";

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "ais-one-parser-"));
  roots.push(root);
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
  const base = { fetchImpl, cacheDir, claudeRegistryPath, noRefresh: true, withProviderBody: true };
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
  seven_day_sonnet: { utilization: 5, resets_at: WEEK },
  account_uuid: UUID,
  organization: { id: "org-SYNTHETIC_FIXTURE", name: "Org SYNTHETIC_FIXTURE", uuid: UUID },
  limits: [{ kind: "weekly_all", group: "weekly", percent: 71, resets_at: WEEK, scope: { model: { id: "model-SYNTHETIC_FIXTURE", display_name: "Fable" }, surface: null } }],
  extra_usage: { is_enabled: false, monthly_limit: null, disabled_reason: "seat_type_not_eligible" },
  cedar_ember: {
    eligible: true, next_grant_id: "grant-SYNTHETIC_FIXTURE-2", exhausted: [],
    grants: [{ id: "grant-SYNTHETIC_FIXTURE-1", label: "full-reset-2611", resets_left: 1, ends_at: WEEK }],
  },
  note: `contact ${EMAIL}`,
  stray: { bearer: `Bearer ${OPAQUE}`, jwt: JWT, key: SK_KEY, other: OPAQUE, deep: [{ value: SK_KEY }] },
});

describe("redactUsageBody (allowlist)", () => {
  test("keeps the usage schema and replaces everything else", () => {
    const redacted = redactUsageBody(rawBody()) as Record<string, any>;
    const text = JSON.stringify(redacted);
    for (const secret of [JWT, SK_KEY, EMAIL, OPAQUE, UUID, "SYNTHETIC_FIXTURE"]) expect(text).not.toContain(secret);
    expect(redacted.account_uuid).toBe("REDACTED");
    expect(redacted.organization).toBe("REDACTED"); // the whole subtree goes with a sensitive key
    expect(redacted.cedar_ember.next_grant_id).toBe("REDACTED");
    expect(redacted.cedar_ember.grants[0]).toEqual({ id: "REDACTED", label: "full-reset-2611", resets_left: 1, ends_at: WEEK });
    expect(redacted.note).toBe("REDACTED");
    expect(redacted.stray.deep[0].value).toBe("REDACTED");
    expect(redacted.limits[0].scope.model).toEqual({ id: "REDACTED", display_name: "Fable" });
    // Figures, times, kinds, labels and the missing session window stay as the provider sent them.
    expect(redacted.five_hour).toBeNull();
    expect(redacted.seven_day).toEqual({ utilization: 71, resets_at: WEEK });
    expect(redacted.seven_day_sonnet).toEqual({ utilization: 5, resets_at: WEEK });
    expect(redacted.limits[0]).toMatchObject({ kind: "weekly_all", group: "weekly", percent: 71, resets_at: WEEK });
    expect(redacted.extra_usage).toEqual({ is_enabled: false, monthly_limit: null, disabled_reason: "seat_type_not_eligible" });
  });

  // Every probe input of the PR review. None may leave a trace of its value.
  const probes: Record<string, unknown> = {
    nestedUnderTokenKey: { access_token: { value: "abc123short" } },
    arrayUnderTokenKey: { refresh_token: ["rt-short-99"] },
    urlWithQueryToken: { upgrade_url: "https://example.com/pay?token=SYNTHETIC_FIXTURE_Zx81kQ0pLm2nB4vC6xD8eF0gH2jK4lM6" },
    urlShortToken: { link: "https://example.com/a?session=ab12cd34" },
    shortHexToken: { trace: "deadbeefcafe1234" },
    hex40: { trace: "0123456789abcdef0123456789abcdef01234567" },
    basicAuth: { hdr: "Basic dXNlcjpwYXNz" },
    tokenPrefix: { hdr: "Token abcdef123456" },
    emailMixedPlus: { note: ["First.Last+Tag", "@", "Example.COM"].join("") },
    emailEncoded: { note: ["user%40", "example", ".test"].join("") },
    emailUpperKey: { EMAIL: "x" },
    apiKeyCamel: { apiKey: "short1" },
    authCap: { Authorization: "short1" },
    upperToken: { ACCESS_TOKEN: "short1" },
    numericStringId: { member: "123456789012345678901234567890" },
    numberUnderIdKey: { account_id: 1234567 },
    displayNameOrg: { organization: { display_name: "Person Name Org" } },
    base64NoDigit: { blob: "QUJDREVGR0hJSktMTU5PUFFSU1RVVldY" },
    emailAddressKey: { emailAddress: "short" },
    sessionKeyCamel: { sessionKey: "sk_short" },
  };
  const LEAK = /abc123short|rt-short|Zx81|ab12cd34|deadbeef|01234567|dXNlcjpw|abcdef123456|Last\+Tag|user%40|short1|sk_short|1234567|Person Name|QUJDREVG|"x"|123456789012/i;
  for (const [name, input] of Object.entries(probes)) {
    test(`probe ${name} leaves no value`, () => {
      expect(JSON.stringify(redactUsageBody(input))).not.toMatch(LEAK);
    });
  }

  // Second review round: scenarios that the first allowlist still let through.
  describe("strict shapes", () => {
    const DIGITS = "482913";
    test("an unknown key keeps only null: numbers, flags and times become REDACTED", () => {
      const out = redactUsageBody({ otp: 482913, pin: 1234, member_number: 123456789012345, flag: true, when: "2026-11-30T05:00:00Z", gone: null, nest: { code: 77, ok: false } }) as Record<string, any>;
      expect(out).toEqual({ otp: "REDACTED", pin: "REDACTED", member_number: "REDACTED", flag: "REDACTED", when: "REDACTED", gone: null, nest: { code: "REDACTED", ok: "REDACTED" } });
      expect(JSON.stringify(out)).not.toContain(DIGITS);
    });

    test("a time carries at most 9 fraction digits, and only at a time key", () => {
      const out = redactUsageBody({
        five_hour: { utilization: 1, resets_at: "2026-11-30T05:00:00.48291348291348291Z" },
        seven_day: { utilization: 1, resets_at: "2026-11-30T05:00:00.482913482Z" },
        limits: [{ kind: "session", percent: 1, resets_at: "2026-11-30T05:00:00.5Z" }],
        extra_usage: { disabled_reason: "2026-11-30T05:00:00Z" },
      }) as Record<string, any>;
      expect(out.five_hour.resets_at).toBe("REDACTED");
      expect(out.seven_day.resets_at).toBe("2026-11-30T05:00:00.482913482Z");
      expect(out.limits[0].resets_at).toBe("2026-11-30T05:00:00.5Z");
      expect(out.extra_usage.disabled_reason).toBe("REDACTED");
      expect(JSON.stringify(out)).not.toContain("48291348291348291");
    });

    const TOKENISH = ["Basic dXNlcjpwYXNz", ["sk", "-ant-api03-abcDEF-ghiJKL"].join(""), "SYNTHETIC_FIXTURE-1111-2222", "00000000-0000-4000-8000-000000000000", "deadbeefcafe1234", "rt_short_99", "a1b2c3d4e5f6a7b8"];
    test("kind, group, surface, currency and the reason keys accept only lowercase snake_case words", () => {
      for (const bad of TOKENISH) {
        const out = redactUsageBody({
          limits: [{ kind: bad, group: bad, scope: { surface: bad } }],
          extra_usage: { currency: bad, disabled_reason: bad },
          cedar_ember: { ineligible_reason: bad },
        }) as Record<string, any>;
        expect(JSON.stringify(out)).not.toContain(bad);
        expect(out.limits[0]).toMatchObject({ kind: "REDACTED", group: "REDACTED" });
      }
      const ok = redactUsageBody({ limits: [{ kind: "weekly_scoped", group: "weekly" }], cedar_ember: { ineligible_reason: "surface" } }) as Record<string, any>;
      expect(ok.limits[0]).toEqual({ kind: "weekly_scoped", group: "weekly" });
      expect(ok.cedar_ember.ineligible_reason).toBe("surface");
    });

    test("a grant label is lowercase words joined by '-', and a display name is plain words", () => {
      for (const bad of TOKENISH) {
        const out = redactUsageBody({ cedar_ember: { grants: [{ label: bad }] }, limits: [{ scope: { model: { display_name: bad } } }] }) as Record<string, any>;
        expect(out.cedar_ember.grants[0].label).toBe("REDACTED");
        expect(out.limits[0].scope.model.display_name).toBe("REDACTED");
      }
      const tooLong = "a-".repeat(21) + "a";
      expect((redactUsageBody({ cedar_ember: { grants: [{ label: tooLong }] } }) as any).cedar_ember.grants[0].label).toBe("REDACTED");
      const ok = redactUsageBody({ cedar_ember: { grants: [{ label: "full-reset-2611" }, { label: "launch-2610-fable" }] }, limits: [{ scope: { model: { display_name: "Fable" } } }, { scope: { model: { display_name: "Opus 4.5" } } }] }) as Record<string, any>;
      expect(ok.cedar_ember.grants.map((g: { label: string }) => g.label)).toEqual(["full-reset-2611", "launch-2610-fable"]);
      expect(ok.limits.map((l: any) => l.scope.model.display_name)).toEqual(["Fable", "Opus 4.5"]);
    });

    describe("the weekly breakdown and the scoped shares", () => {
      const AS_OF = "2026-11-30T05:00:00.123456789Z";
      const STARTED = "2026-11-24T05:00:00Z";
      const breakdown = () => ({
        seven_day_breakdown: {
          as_of: AS_OF, window_started_at: STARTED,
          rows: [
            { key: "weekly_all", display_name: "All models", percent: 100, percent_of_limit: 100 },
            { key: "seven_day_opus", display_name: "Opus 4.5", percent: 12.5, percent_of_limit: 40.25 },
          ],
        },
        weekly_scoped_shares: [{ limit_index: 0, used_percent_of_weekly: 12.5, allowance_percent_of_weekly: 30 }, { limit_index: 1, used_percent_of_weekly: 0, allowance_percent_of_weekly: 70 }],
      });

      test("numbers, times and strict labels pass through unchanged", () => {
        expect(redactUsageBody(breakdown())).toEqual(breakdown());
      });

      test("a token-shaped, email or id value at the same keys is still redacted", () => {
        const bad = [EMAIL, SK_KEY, OPAQUE, UUID, JWT, "deadbeefcafe1234", "Basic dXNlcjpwYXNz"];
        for (const value of bad) {
          const out = redactUsageBody({
            seven_day_breakdown: {
              as_of: value, window_started_at: value,
              rows: [{ key: value, display_name: value, percent: value, percent_of_limit: value }],
            },
            weekly_scoped_shares: [{ limit_index: value, used_percent_of_weekly: value, allowance_percent_of_weekly: value }],
          }) as Record<string, any>;
          expect(JSON.stringify(out)).not.toContain(value);
          expect(out.seven_day_breakdown.as_of).toBe("REDACTED");
          expect(out.seven_day_breakdown.window_started_at).toBe("REDACTED");
          expect(out.seven_day_breakdown.rows[0]).toEqual({ key: "REDACTED", display_name: "REDACTED", percent: "REDACTED", percent_of_limit: "REDACTED" });
          expect(out.weekly_scoped_shares[0]).toEqual({ limit_index: "REDACTED", used_percent_of_weekly: "REDACTED", allowance_percent_of_weekly: "REDACTED" });
        }
      });

      test("a time has at most 9 fraction digits, and a non-finite number is redacted", () => {
        const out = redactUsageBody({
          seven_day_breakdown: { as_of: "2026-11-30T05:00:00.48291348291348291Z", window_started_at: STARTED, rows: [{ key: "weekly_all", percent: Number.POSITIVE_INFINITY }] },
          weekly_scoped_shares: [{ limit_index: Number.NaN }],
        }) as Record<string, any>;
        expect(out.seven_day_breakdown.as_of).toBe("REDACTED");
        expect(out.seven_day_breakdown.rows[0].percent).toBe("REDACTED");
        expect(out.weekly_scoped_shares[0].limit_index).toBe("REDACTED");
      });

      test("a number outside its range, or a numeric string, is redacted at every new number key", () => {
        const wide = [4111111111111111, -987654321, 1e21, "123456", 1000.5, -0.5, "12.5"];
        for (const value of wide) {
          const out = redactUsageBody({
            seven_day_breakdown: { rows: [{ key: "weekly_all", percent: value, percent_of_limit: value }] },
            weekly_scoped_shares: [{ limit_index: value, used_percent_of_weekly: value, allowance_percent_of_weekly: value }],
          }) as Record<string, any>;
          expect(out.seven_day_breakdown.rows[0]).toEqual({ key: "weekly_all", percent: "REDACTED", percent_of_limit: "REDACTED" });
          expect(out.weekly_scoped_shares[0]).toEqual({ limit_index: "REDACTED", used_percent_of_weekly: "REDACTED", allowance_percent_of_weekly: "REDACTED" });
          expect(JSON.stringify(out)).not.toMatch(/4111111111111111|987654321|1e\+?21|123456|12\.5/);
        }
      });

      test("the bounds are 0 to 1000 for a percentage and a whole number 0 to 49 for an index", () => {
        const out = redactUsageBody({
          seven_day_breakdown: { rows: [{ percent: 0, percent_of_limit: 1000 }, { percent: 100.25 }] },
          weekly_scoped_shares: [{ limit_index: 0, used_percent_of_weekly: 0 }, { limit_index: 49, allowance_percent_of_weekly: 1000 }, { limit_index: 50 }, { limit_index: 1.5 }],
        }) as Record<string, any>;
        expect(out.seven_day_breakdown.rows).toEqual([{ percent: 0, percent_of_limit: 1000 }, { percent: 100.25 }]);
        expect(out.weekly_scoped_shares.map((r: { limit_index: unknown }) => r.limit_index)).toEqual([0, 49, "REDACTED", "REDACTED"]);
      });

      test("any other key in these structures stays redacted", () => {
        const out = redactUsageBody({
          seven_day_breakdown: { as_of: AS_OF, note: 42, rows: [{ key: "weekly_all", percent: 1, member_number: 123456, account_id: 77 }] },
          weekly_scoped_shares: [{ limit_index: 0, extra_count: 9, user: { id: 5 } }],
        }) as Record<string, any>;
        expect(out.seven_day_breakdown.note).toBe("REDACTED");
        expect(out.seven_day_breakdown.rows[0]).toEqual({ key: "weekly_all", percent: 1, member_number: "REDACTED", account_id: "REDACTED" });
        expect(out.weekly_scoped_shares[0]).toEqual({ limit_index: 0, extra_count: "REDACTED", user: "REDACTED" });
      });
    });

    test("key names stay only as short lowercase snake_case; any other key becomes REDACTED", () => {
      const out = redactUsageBody({ deadbeefcafe1234: 1, sk_live_abc123: true, Mixed_Case: null, seven_day_sonnet: { utilization: 5 }, abc12: null, [`${"a".repeat(13)}`]: null, "a@b": null }) as Record<string, unknown>;
      expect(Object.keys(out).sort()).toEqual(["REDACTED", "abc12", "seven_day_sonnet"].sort());
      expect(JSON.stringify(out)).not.toMatch(/deadbeef|sk_live|Mixed_Case/);
    });
  });

  test("a secret used as a key name is replaced, and bodies that are no object or too large are dropped", () => {
    expect(JSON.stringify(redactUsageBody({ [SK_KEY]: 1, [EMAIL]: 2 }))).not.toMatch(/SYNTHETIC_FIXTURE/);
    expect(redactUsageBody("text")).toBeUndefined();
    expect(redactUsageBody(null)).toBeUndefined();
    expect(redactUsageBody({ big: "x".repeat(40_000) })).toBeDefined(); // the string is replaced, so the body is small
    // Over 32 KB (counted in bytes) the body is dropped, never cut.
    const letters = (i: number) => `a${i.toString(26).replace(/[0-9]/g, (d) => String.fromCharCode(112 + Number(d)))}`; // plain lowercase keys
    expect(redactUsageBody({ five_hour: null, many: Object.fromEntries(Array.from({ length: 6000 }, (_, i) => [letters(i), true])) })).toBeUndefined();
  });

  test("redaction is stable: a second pass changes nothing", () => {
    const once = redactUsageBody(rawBody());
    expect(redactUsageBody(once)).toEqual(once);
  });
});

describe("the stored raw body", () => {
  test("the direct read stores the redacted body, every gateway read returns it, and the file is private", async () => {
    const { directFull, savedFull, cacheDir } = await bothReads(rawBody());
    for (const read of [directFull, savedFull]) {
      expect(JSON.stringify(read.providerBody)).not.toMatch(/SYNTHETIC_FIXTURE/);
      expect((read.providerBody as { seven_day: unknown }).seven_day).toEqual({ utilization: 71, resets_at: WEEK });
      expect(read.providerBodyAt).toBe("2026-11-30T05:00:00.000Z");
    }
    const path = join(cacheDir, "claude-usage-body", "acct.json");
    const file = readFileSync(path, "utf8");
    expect(file).not.toMatch(/SYNTHETIC_FIXTURE/);
    expect(file).not.toContain("example.com");
    expect(file).not.toContain(UUID);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  test("without the gateway flag no answer carries the body", async () => {
    const { identity, cacheDir, claudeRegistryPath } = setup();
    const fetchImpl = (async (url: unknown) => (String(url).endsWith("/api/oauth/profile") ? new Response("{}", { status: 500 }) : Response.json(rawBody()))) as unknown as typeof fetch;
    const deps = { fetchImpl, cacheDir, claudeRegistryPath, noRefresh: true, now: () => Date.parse("2026-11-30T05:00:00.000Z") };
    for (const read of [await fetchMemberUsage(identity, { ...deps, fresh: true }), await fetchMemberUsage(identity, deps)]) {
      expect("providerBody" in read).toBe(false);
      expect("providerBodyAt" in read).toBe(false);
    }
    // The body is stored all the same, for the gateway reading.
    expect((await fetchMemberUsage(identity, { ...deps, withProviderBody: true })).providerBodyAt).toBe("2026-11-30T05:00:00.000Z");
  });

  test("a stored file that holds a secret (written by another version) is redacted again on read", async () => {
    const { identity, cacheDir, claudeRegistryPath } = setup();
    mkdirSync(join(cacheDir, "claude-usage-body"), { recursive: true });
    writeFileSync(join(cacheDir, "claude-usage-body", "acct.json"), JSON.stringify({ at: "2026-11-30T04:00:00.000Z", body: rawBody() }));
    const fetchImpl = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
    const usage = await fetchMemberUsage(identity, { fetchImpl, cacheDir, claudeRegistryPath, noRefresh: true, fresh: true, withProviderBody: true });
    expect(usage.providerBodyAt).toBe("2026-11-30T04:00:00.000Z");
    expect(JSON.stringify(usage.providerBody)).not.toMatch(/SYNTHETIC_FIXTURE|example\.com/);
  });
});
