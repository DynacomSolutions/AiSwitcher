import { describe, expect, test } from "bun:test";
import type { AccountTree } from "../src/lib/account-tree.ts";
import {
  afterView,
  EMPTY_RESET_LOG_FILTERS,
  hasResetLogFilters,
  mapLegacyResetLogIdentities,
  resetLogScope,
  isCompleteDate,
  isIsoDate,
  needsCanonicalSearch,
  percentText,
  readResetLogFilters,
  resetLogPath,
  resetLogPollMs,
  resetLogRequest,
  resetLogSearch,
  windowName,
  withResetLogFilter,
} from "../src/lib/reset-log.ts";

const url = (search: string) => new URLSearchParams(search);

describe("reset log filters in the URL", () => {
  test("a plain address means no filter", () => {
    expect(readResetLogFilters(url(""))).toEqual(EMPTY_RESET_LOG_FILTERS);
    expect(hasResetLogFilters(readResetLogFilters(url("")))).toBe(false);
    expect(needsCanonicalSearch(url(""))).toBe(false);
  });

  test("the URL alone reproduces the view and the request", () => {
    const search = "identity=SYNTHETIC_FIXTURE-member-a&provider=claude&trigger=auto&outcome=error&from=2026-11-01&to=2026-11-28";
    const filters = readResetLogFilters(url(search));
    expect(filters).toEqual({ identity: ["SYNTHETIC_FIXTURE-member-a"], pool: [], provider: ["claude"], trigger: ["auto"], outcome: ["error"], from: "2026-11-01", to: "2026-11-28" });
    expect(resetLogSearch(filters).toString()).toBe(search);
    expect(needsCanonicalSearch(url(search))).toBe(false);
    // A bare name needs the tree to become an account token: with no tree it names no account.
    expect(resetLogRequest(filters)).toEqual({ limit: 50, provider: "claude", trigger: "auto", outcome: "error", from: "2026-11-01T00:00:00+07:00", to: "2026-11-28T23:59:59.999+07:00" });
  });

  test("the date filters are ICT days: a boundary instant falls on the right day", () => {
    const query = resetLogRequest({ ...EMPTY_RESET_LOG_FILTERS, from: "2026-11-28", to: "2026-11-28" });
    // 2026-11-28 00:00 ICT is 2026-11-27 17:00 UTC. The day ends one millisecond before the next ICT midnight.
    expect(query.from).toBe("2026-11-28T00:00:00+07:00");
    expect(Date.parse(query.from!)).toBe(Date.parse("2026-11-27T17:00:00.000Z"));
    expect(Date.parse(query.to!)).toBe(Date.parse("2026-11-28T16:59:59.999Z"));
    expect(Date.parse(query.to!) + 1).toBe(Date.parse("2026-11-28T17:00:00.000Z"));
    // The URL keeps the plain date.
    expect(resetLogSearch({ ...EMPTY_RESET_LOG_FILTERS, from: "2026-11-28" }).toString()).toBe("from=2026-11-28");
  });

  test("a date still being typed is not complete", () => {
    // A date field reports a year such as 0002 while "2026" is half typed.
    expect(isCompleteDate("0002-11-28")).toBe(false);
    expect(isCompleteDate("0202-11-28")).toBe(false);
    expect(isCompleteDate("2026-11-28")).toBe(true);
    expect(isCompleteDate("2026-02-30")).toBe(false);
    expect(isCompleteDate("")).toBe(false);
  });

  test("the poll covers the first page only", () => {
    expect(resetLogPollMs(0, 60_000)).toBe(60_000);
    expect(resetLogPollMs(1, 60_000)).toBe(60_000);
    expect(resetLogPollMs(2, 60_000)).toBe(false);
  });

  test("an invalid or unknown value is dropped, and the address is corrected", () => {
    const search = "provider=grok&trigger=sometimes&outcome=maybe&from=2026-02-30&to=yesterday&identity=%20&junk=1&outcome=error";
    expect(readResetLogFilters(url(search))).toEqual(EMPTY_RESET_LOG_FILTERS);
    expect(needsCanonicalSearch(url(search))).toBe(true);
    expect(resetLogSearch(readResetLogFilters(url("provider=codex&trigger=nope"))).toString()).toBe("provider=codex");
    expect(resetLogSearch(readResetLogFilters(url("provider=codex,grok,claude&outcome=error,nope"))).toString()).toBe("provider=claude%2Ccodex&outcome=error");
  });

  test("keys are written in a fixed order", () => {
    const params = url("to=2026-11-28&provider=codex&identity=a");
    expect(needsCanonicalSearch(params)).toBe(true);
    expect(resetLogSearch(readResetLogFilters(params)).toString()).toBe("identity=a&provider=codex&to=2026-11-28");
  });

  test("changing one filter keeps the others and an empty value removes the key", () => {
    const before = url("identity=a&provider=codex");
    expect(withResetLogFilter(before, "outcome", "reset").toString()).toBe("identity=a&provider=codex&outcome=reset");
    expect(withResetLogFilter(before, "provider", "").toString()).toBe("identity=a");
    expect(withResetLogFilter(before, "provider", ["codex", "claude"]).toString()).toBe("identity=a&provider=claude%2Ccodex");
    expect(withResetLogFilter(before, "provider", []).toString()).toBe("identity=a");
    expect(withResetLogFilter(before, "trigger", "bogus").toString()).toBe("identity=a&provider=codex");
  });

  test("a date must be a real calendar day", () => {
    expect(isIsoDate("2026-11-28")).toBe(true);
    expect(isIsoDate("2028-02-29")).toBe(true);
    expect(isIsoDate("2026-02-29")).toBe(false);
    expect(isIsoDate("2026-13-01")).toBe(false);
    expect(isIsoDate("28-11-2026")).toBe(false);
    expect(isIsoDate("")).toBe(false);
  });

  test("the cursor goes into the request of the next page", () => {
    expect(resetLogRequest(EMPTY_RESET_LOG_FILTERS, undefined, "SYNTHETIC_FIXTURE-cursor", 20)).toEqual({ limit: 20, before: "SYNTHETIC_FIXTURE-cursor" });
  });

  test("the link from the Limits page filters by identity and encodes the name", () => {
    expect(resetLogPath("SYNTHETIC_FIXTURE-member-a")).toBe("/logs/resets?identity=SYNTHETIC_FIXTURE-member-a");
    expect(resetLogPath("a b&c")).toBe("/logs/resets?identity=a+b%26c");
    expect(readResetLogFilters(url(resetLogPath("a b&c").split("?")[1]!)).identity).toEqual(["a b&c"]);
    expect(resetLogPath()).toBe("/logs/resets");
  });
});

describe("reset log lists, identity tree and old links", () => {
  const tree: AccountTree = {
    providers: [
      { provider: "claude", pools: [{ provider: "claude", name: "pool-t", members: [
        { provider: "claude", name: "m1", label: "m1", retired: false }, { provider: "claude", name: "m2", label: "m2", retired: false }] }],
        direct: [{ provider: "claude", name: "acct-s", label: "acct-s", retired: false }], retired: [] },
      { provider: "codex", pools: [], direct: [{ provider: "codex", name: "acct-s", label: "acct-s", retired: false }], retired: [] },
    ],
  };

  test("one value, several values, the old single form and an empty list", () => {
    expect(readResetLogFilters(url("provider=claude")).provider).toEqual(["claude"]);
    expect(readResetLogFilters(url("provider=codex%2Cclaude")).provider).toEqual(["claude", "codex"]);
    expect(readResetLogFilters(url("provider=")).provider).toEqual([]);
    expect(resetLogSearch(readResetLogFilters(url("provider=codex,claude,claude"))).toString()).toBe("provider=claude%2Ccodex");
    expect(needsCanonicalSearch(url("provider=codex,claude"))).toBe(true);
    expect(needsCanonicalSearch(url("provider=claude%2Ccodex"))).toBe(false);
  });

  test("a pool stays a pool in the address and the request holds its members", () => {
    const filters = readResetLogFilters(url("pool=claude.pool-t&identity=codex.acct-s"));
    expect(resetLogSearch(filters).toString()).toBe("identity=codex.acct-s&pool=claude.pool-t");
    expect(resetLogRequest(filters, tree).account).toBe("claude.m1,claude.m2,codex.acct-s");
    expect(resetLogScope(filters, tree)).toEqual({ empty: false, account: ["claude.m1", "claude.m2", "codex.acct-s"] });
  });

  test("a selection that names no account is empty and makes no request", () => {
    expect(resetLogScope(readResetLogFilters(url("pool=claude.pool-g")), tree).empty).toBe(true);
    expect(resetLogScope(EMPTY_RESET_LOG_FILTERS, tree).empty).toBe(false);
  });

  test("an old bare name becomes the tokens of every identity with that name, and an unknown name is dropped", () => {
    expect(mapLegacyResetLogIdentities(url("identity=acct-s&provider=claude"), tree)?.toString()).toBe("identity=claude.acct-s%2Ccodex.acct-s&provider=claude");
    expect(mapLegacyResetLogIdentities(url("identity=nobody"), tree)?.toString()).toBe("");
    expect(mapLegacyResetLogIdentities(url("identity=claude.acct-s"), tree)).toBeNull();
    expect(mapLegacyResetLogIdentities(url("identity=acct-s"), undefined)).toBeNull();
  });
});

describe("reset log row text", () => {
  test("a window shows its label, else a readable key", () => {
    expect(windowName({ key: "five_hour", label: null })).toBe("5-hour");
    expect(windowName({ key: "weekly_opus", label: null })).toBe("Weekly Opus");
    expect(windowName({ key: "weekly_fable", label: null })).toBe("Weekly fable");
    expect(windowName({ key: "weekly", label: "week (all)" })).toBe("week (all)");
  });

  test("a percentage keeps one decimal at most and is never clamped or invented", () => {
    expect(percentText(62)).toBe("62%");
    expect(percentText(62.46)).toBe("62.5%");
    expect(percentText(0)).toBe("0%");
    expect(percentText(104)).toBe("104%");
    expect(percentText(Number.NaN)).toBe("unknown");
  });

  test("only a reset that worked waits for the next reading", () => {
    const windows = [{ key: "weekly", label: null, percent: 3, resetsAt: null }];
    expect(afterView({ outcome: "reset", after: null, afterAt: null })).toEqual({ kind: "waiting" });
    expect(afterView({ outcome: "error", after: null, afterAt: null })).toEqual({ kind: "none" });
    expect(afterView({ outcome: "no_credit", after: null, afterAt: null })).toEqual({ kind: "none" });
    expect(afterView({ outcome: "reset", after: windows, afterAt: "2026-11-28T01:00:00Z" })).toEqual({ kind: "windows", windows, at: "2026-11-28T01:00:00Z" });
  });
});
