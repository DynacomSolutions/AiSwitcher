import { describe, expect, test } from "bun:test";
import { visibleResetLines } from "../../apps/web/src/features/accounts/reset-lines.ts";
import type { AutoResetLastClaim, ManualResetInfo, ResetGrant, ToolLimitResult } from "../../apps/web/src/types/api.ts";

const NOW = Date.parse("2026-12-02T00:00:00Z");
const row = (tool: string, manualReset?: ManualResetInfo): ToolLimitResult => ({
  toolName: tool, provider: tool, identity: { name: "SYNTHETIC_FIXTURE-a", label: "a", configDir: "x" }, status: "live", windows: [],
  ...(manualReset ? { manualReset } : {}),
} as unknown as ToolLimitResult);
const grant = (id: string, kind: ResetGrant["kind"], resetsLeft: number, extra: Partial<ResetGrant> = {}): ResetGrant => ({ id, kind, resetsLeft, usableNow: true, paused: false, ...extra });
const claude = (grants: ResetGrant[], extra: Partial<ManualResetInfo> = {}) => row("claude", { availableCount: grants.length, grants, ...extra });
const claim: AutoResetLastClaim = { pool: "SYNTHETIC_FIXTURE-pool", identity: "a", startedAt: "2026-12-01T00:00:00Z", status: "reset" };

describe("visibleResetLines", () => {
  test("an account with no reset data shows no line", () => {
    const lines = visibleResetLines({ limits: [row("claude")] }, NOW);
    expect(lines.credits).toEqual([]);
    expect(lines.compact).toBeNull();
    expect(lines.lastClaim).toBeUndefined();
    expect(lines.stale).toBe(false);
  });

  describe("Claude grants, per kind", () => {
    for (const kind of ["full", "fable", "other"] as const) {
      test(`${kind}: zero left is hidden`, () => {
        expect(visibleResetLines({ limits: [claude([grant("g", kind, 0)])] }, NOW).credits).toEqual([]);
      });
      test(`${kind}: an empty list is hidden`, () => {
        expect(visibleResetLines({ limits: [claude([])] }, NOW).compact).toBeNull();
      });
      test(`${kind}: one left shows exactly one line`, () => {
        const lines = visibleResetLines({ limits: [claude([grant("g", kind, 1)])] }, NOW);
        expect(lines.credits.map((c) => c.kind)).toEqual([kind]);
        expect(lines.compact).toMatch(/^Reset credits: 1 /);
      });
      test(`${kind}: several left sum on the compact line`, () => {
        const lines = visibleResetLines({ limits: [claude([grant("a", kind, 2), grant("b", kind, 1)])] }, NOW);
        expect(lines.credits).toHaveLength(2);
        expect(lines.compact).toMatch(/^Reset credits: 3 /);
      });
    }
    test("a type at zero is hidden while another type shows", () => {
      const lines = visibleResetLines({ limits: [claude([grant("a", "full", 0), grant("b", "fable", 2)])] }, NOW);
      expect(lines.credits.map((c) => c.kind)).toEqual(["fable"]);
      expect(lines.compact).toBe("Reset credits: 2 Fable only");
    });
    test("an expired credit that still has resets left stays", () => {
      const lines = visibleResetLines({ limits: [claude([grant("a", "full", 1, { endsAt: "2020-01-01T00:00:00Z" })])] }, NOW);
      expect(lines.credits).toHaveLength(1);
      expect(lines.credits[0]!.endsAt).toBe("2020-01-01T00:00:00Z");
    });
  });

  describe("cooldown, stale and captured time", () => {
    test("no cooldown line without a cooldown", () => {
      expect(visibleResetLines({ limits: [claude([grant("a", "full", 1)])] }, NOW).cooldownUntil).toBeUndefined();
    });
    test("a past cooldown is hidden", () => {
      expect(visibleResetLines({ limits: [claude([grant("a", "full", 1)], { cooldownUntil: "2020-01-01T00:00:00Z" })] }, NOW).cooldownUntil).toBeUndefined();
    });
    test("a future cooldown shows with a credit", () => {
      expect(visibleResetLines({ limits: [claude([grant("a", "full", 1)], { cooldownUntil: "2030-01-01T00:00:00Z" })] }, NOW).cooldownUntil).toBe("2030-01-01T00:00:00Z");
    });
    test("a future cooldown with no credit is hidden", () => {
      expect(visibleResetLines({ limits: [claude([grant("a", "full", 0)], { cooldownUntil: "2030-01-01T00:00:00Z", stale: true, grantsCapturedAt: "2026-12-01T00:00:00Z" })] }, NOW)).toMatchObject({ credits: [], stale: false });
    });
    test("stale and captured time show with a credit only", () => {
      const lines = visibleResetLines({ limits: [claude([grant("a", "full", 1)], { stale: true, grantsCapturedAt: "2026-12-01T00:00:00Z" })] }, NOW);
      expect(lines.stale).toBe(true);
      expect(lines.capturedAt).toBe("2026-12-01T00:00:00Z");
    });
  });

  describe("Codex account-level credits", () => {
    const codex = (m: Partial<ManualResetInfo>) => row("codex", { availableCount: 0, ...m });
    test("zero available and no expiry list is hidden", () => {
      expect(visibleResetLines({ limits: [codex({})] }, NOW).credits).toEqual([]);
    });
    test("one available shows one line", () => {
      const lines = visibleResetLines({ limits: [codex({ availableCount: 1, label: "Weekly reset" })] }, NOW);
      expect(lines.credits.map((c) => [c.kind, c.left, c.label])).toEqual([["credit", 1, "Weekly reset"]]);
      expect(lines.compact).toBe("Reset credits: 1 Reset credit");
    });
    test("several available show the count", () => {
      const lines = visibleResetLines({ limits: [codex({ availableCount: 3 })] }, NOW);
      expect(lines.credits[0]!.left).toBe(3);
      expect(lines.compact).toBe("Reset credits: 3 Reset credit");
    });
    test("an expiry list keeps an expired credit and sets the count", () => {
      const lines = visibleResetLines({ limits: [codex({ availableCount: 0, creditExpiries: [{ id: "a", endsAt: "2020-01-01T00:00:00Z" }, { id: "b", endsAt: "2030-01-01T00:00:00Z" }] })] }, NOW);
      expect(lines.credits).toHaveLength(1);
      expect(lines.credits[0]!.expiries!.map((c) => c.id)).toEqual(["a", "b"]);
      expect(lines.credits[0]!.left).toBe(2);
    });
    test("a label names the type: full, fable, else a plain credit", () => {
      expect(visibleResetLines({ limits: [codex({ availableCount: 1, label: "Full reset" })] }, NOW).credits[0]!.kind).toBe("full");
      expect(visibleResetLines({ limits: [codex({ availableCount: 1, label: "Fable reset" })] }, NOW).credits[0]!.kind).toBe("fable");
      expect(visibleResetLines({ limits: [codex({ availableCount: 1 })] }, NOW).credits[0]!.kind).toBe("credit");
    });
    test("a count of zero with a stale flag is hidden", () => {
      expect(visibleResetLines({ limits: [codex({ availableCount: 0, stale: true })] }, NOW)).toMatchObject({ credits: [], stale: false, compact: null });
    });
  });

  describe("last automatic claim", () => {
    test("no claim, no line", () => {
      expect(visibleResetLines({ limits: [], autoResetSupported: true }, NOW).lastClaim).toBeUndefined();
    });
    test("a claim shows", () => {
      expect(visibleResetLines({ limits: [], claim, autoResetSupported: true }, NOW).lastClaim).toBe(claim);
    });
    test("a left-out account shows none", () => {
      expect(visibleResetLines({ limits: [], claim, leftOut: true }, NOW).lastClaim).toBeUndefined();
    });
    test("a provider without automatic reset shows none", () => {
      expect(visibleResetLines({ limits: [], claim, autoResetSupported: false }, NOW).lastClaim).toBeUndefined();
    });
  });

  test("rows of several providers add up in one compact line", () => {
    const lines = visibleResetLines({ limits: [claude([grant("a", "full", 1)]), row("codex", { availableCount: 2 })] }, NOW);
    expect(lines.compact).toBe("Reset credits: 1 Full, 2 Reset credit");
  });
});
