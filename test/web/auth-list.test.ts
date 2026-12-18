import { describe, expect, test } from "bun:test";
import { combineAuthRows, showTokenRefresh } from "../../apps/web/src/lib/auth-list.ts";
import type { AuthEntry, RenewalRow } from "../../apps/web/src/types/api.ts";

const NOW = Date.parse("2026-11-27T06:00:00.000Z");
const entry = (toolName: AuthEntry["toolName"], identity: string, over: Partial<AuthEntry> = {}): AuthEntry => ({ toolName, identity, kind: "oauth", state: "ok", fixable: ["login"], ...over });
const gw = (tool: string, identity: string, over: Partial<NonNullable<RenewalRow["gateway"]>> = {}): RenewalRow => ({
  tool, identity, renewer: "gateway", note: "", host: null,
  gateway: { provider: tool, identity, lastRefreshAt: "2026-11-27T04:00:00.000Z", lastRefreshReplica: null, lastError: null, expiresAt: "2026-11-27T12:00:00.000Z", nextRefreshAt: "2026-11-27T08:00:00.000Z", revoked: false, ...over },
});

const ENTRIES = [
  entry("codex", "b-codex"),
  entry("claude", "a-claude", { expiresAt: "2026-11-27T09:00:00.000Z" }),
  entry("codex", "c-dead", { state: "expired" }),
  entry("zai", "d-key", { kind: "apikey", fixable: ["zai-key"] }),
  entry("codex", "e-old", { state: "retired" }),
];
const RENEWALS = [
  gw("codex", "b-codex"),
  gw("claude", "a-claude", { expiresAt: "2026-11-27T09:00:00.000Z", nextRefreshAt: "2026-11-27T07:00:00.000Z" }),
  gw("codex", "c-dead", { revoked: true, expiresAt: null, nextRefreshAt: null, lastError: { at: "2026-11-26T22:53:00.000Z", code: "refresh_token_invalidated", detail: "dead" } }),
  gw("grok", "f-renewal-only"),
  gw("codex", "e-old"),
];
const rows = combineAuthRows(ENTRIES, RENEWALS, NOW);
const keys = (r: { key: string }[]) => r.map((x) => x.key);

describe("combineAuthRows", () => {
  test("one row per active identity and tool, with a renewal-only key kept and retired excluded", () => {
    expect(keys(rows)).toEqual(["codex/b-codex", "claude/a-claude", "codex/c-dead", "zai/d-key", "grok/f-renewal-only"]);
  });
  test("a healthy gateway login shows expiry, last and next renewal and who renews it", () => {
    expect(rows[0]).toMatchObject({ expires: "in 6h", lastRenewal: "2h ago", nextRenewal: "in 2h", renewedBy: "Gateway", error: null, attention: false });
  });
  test("a revoked login needs attention and shows its last error", () => {
    const dead = rows.find((r) => r.key === "codex/c-dead")!;
    expect(dead.attention).toBe(true);
    expect(dead.error).toContain("refresh_token_invalidated");
    expect(dead.nextRenewal).toBe("-");
  });
  test("a login with no renewal row shows dashes, never a made-up renewal", () => {
    expect(rows.find((r) => r.key === "zai/d-key")).toMatchObject({ lastRenewal: "-", nextRenewal: "-", renewedBy: "-", error: null, attention: false });
  });
  test("a retired identity is excluded even when a renewal row exists for it", () => {
    expect(rows.find((r) => r.key === "codex/e-old")).toBeUndefined();
  });
  test("a healthy login missing required scopes needs attention and surfaces the reason", () => {
    const list = combineAuthRows(
      [
        entry("claude", "voice-old", {
          grantedScopes: ["user:profile", "user:inference"],
          missingScopes: ["user:voice"],
          needsReauthReason: "Reauthenticate to grant voice access (user:voice)",
        }),
      ],
      [gw("claude", "voice-old")],
      NOW,
    );
    expect(list[0]).toMatchObject({
      attention: true,
      grantedScopes: ["user:profile", "user:inference"],
      missingScopes: ["user:voice"],
      needsReauthReason: "Reauthenticate to grant voice access (user:voice)",
    });
  });
});

describe("renewal information on each row", () => {
  const host = (tool: string, identity: string, over: Partial<NonNullable<RenewalRow["host"]>> = {}): RenewalRow => ({
    tool, identity, renewer: "host", gateway: null, note: "",
    host: { lastAttemptAt: "2026-11-27T05:00:00.000Z", lastSuccessAt: "2026-11-27T05:00:00.000Z", lastError: null, lastDetail: null, revoked: false, consecutiveFailures: 0, running: false, ...over },
  });
  const make = (entries: AuthEntry[], renewals: RenewalRow[]) => combineAuthRows(entries, renewals, NOW);
  test("each row carries its kind and its renewal status label", () => {
    expect(rows.find((r) => r.key === "codex/b-codex")).toMatchObject({ kind: "oauth", status: { tone: "ok", label: "Renewing" } });
    expect(rows.find((r) => r.key === "codex/c-dead")).toMatchObject({ status: { tone: "destructive", label: "Sign-in needed" } });
    expect(rows.find((r) => r.key === "zai/d-key")).toMatchObject({ kind: "apikey", status: null });
    expect(rows.find((r) => r.key === "grok/f-renewal-only")).toMatchObject({ kind: null });
  });
  test("the status label covers a failed refresh, repeated failures, a missing admin and a pool", () => {
    const list = make(
      [entry("claude", "pool-a", { kind: "none", state: "gateway" })],
      [
        gw("codex", "failed", { lastError: { at: "2026-11-27T05:30:00.000Z", code: "transport", detail: "x" } }),
        host("kimi", "three", { consecutiveFailures: 3, lastError: "boom" }),
        host("kimi", "detail", { lastDetail: "kept fresh by another host" }),
        { tool: "grok", identity: "no-admin", renewer: "gateway", gateway: null, gatewayState: "unconfigured", note: "", host: null },
        { tool: "claude", identity: "pool-a", renewer: "pool", gateway: null, note: "", host: null },
      ],
    );
    const label = (key: string) => list.find((r) => r.key === key)?.status?.label;
    expect(label("codex/failed")).toBe("Last refresh failed");
    expect(label("kimi/three")).toBe("3 failures in a row");
    expect(label("kimi/detail")).toBe("kept fresh by another host");
    expect(label("grok/no-admin")).toBe("Gateway admin not set up here");
    expect(label("claude/pool-a")).toBe("Members renewed by the gateway");
  });
  test("the probe detail shows for a healthy row and retired rows are omitted", () => {
    const list = make([entry("codex", "ok-one", { detail: "via gateway: renewed" }), entry("codex", "old", { state: "retired", detail: "retired" })], []);
    expect(list.find((r) => r.key === "codex/ok-one")?.detail).toBe("via gateway: renewed");
    expect(list.find((r) => r.key === "codex/old")).toBeUndefined();
  });
});

describe("showTokenRefresh", () => {
  test("a login that this host renews uses Run host renewal, not the weaker Refresh token", () => {
    const hostRow = combineAuthRows(
      [entry("kimi", "k-host", { fixable: ["refresh", "login"] })],
      [{ tool: "kimi", identity: "k-host", renewer: "host", gateway: null, note: "", host: { lastAttemptAt: null, lastSuccessAt: null, lastError: null, lastDetail: null, revoked: false, consecutiveFailures: 0, running: false } }],
      NOW,
    )[0]!;
    expect(hostRow.canRefreshHere).toBe(true);
    expect(showTokenRefresh(hostRow)).toBe(false);
  });
  test("a login with no host renewal keeps Refresh token", () => {
    const row = combineAuthRows([entry("kimi", "k-plain", { fixable: ["refresh"] })], [], NOW)[0]!;
    expect(showTokenRefresh(row)).toBe(true);
  });
});
