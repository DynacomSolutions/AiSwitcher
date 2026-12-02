import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { visibleResetLines } from "../../apps/web/src/features/accounts/reset-lines.ts";
import type { ManualResetInfo, ResetGrant, ToolLimitResult } from "../../apps/web/src/types/api.ts";

const NOW = Date.parse("2026-12-03T00:00:00Z");

const readWeb = (relPath: string): string =>
  readFileSync(new URL(`../../apps/web/src/${relPath}`, import.meta.url), "utf8");

const limitRow = (tool: string, manualReset?: ManualResetInfo, extra: Partial<ToolLimitResult> = {}): ToolLimitResult => ({
  toolName: tool,
  provider: tool,
  identity: { name: `SYNTHETIC_FIXTURE-${tool}`, label: tool, configDir: "x" },
  status: "live",
  windows: [],
  ...(manualReset ? { manualReset } : {}),
  ...extra,
} as unknown as ToolLimitResult);

const grant = (id: string, kind: ResetGrant["kind"], resetsLeft: number, extra: Partial<ResetGrant> = {}): ResetGrant => ({
  id,
  kind,
  resetsLeft,
  usableNow: true,
  paused: false,
  ...extra,
});

describe("AccountMenu", () => {
  const actionsSource = readWeb("features/accounts/account-actions.tsx");
  const detailSource = readWeb("features/accounts/detail.tsx");
  const menuStart = actionsSource.indexOf("export function AccountMenu");
  const menuSource = menuStart >= 0 ? actionsSource.slice(menuStart) : "";

  test("does not render Sign in to Google One AI or accept geminiSignIn", () => {
    expect(menuStart).toBeGreaterThan(-1);
    expect(actionsSource).not.toContain("Sign in to Google One AI");
    expect(actionsSource).not.toContain("geminiSignIn");
    expect(actionsSource).not.toContain('useStartLogin("gemini"');
    expect(detailSource).not.toContain("geminiSignIn");
  });

  test("contains no provider-specific action for Claude, Codex, SubQ, or Bedrock", () => {
    for (const provider of ["claude", "codex", "subq", "bedrock", "gemini"]) {
      expect(menuSource).not.toContain(`"${provider}"`);
    }
    expect(menuSource).toContain("if (!wrapped) return null;");
  });
});

describe("Compact AccountCard reset credits", () => {
  const cardSource = readWeb("features/accounts/account-card.tsx");
  const creditsSource = readWeb("features/accounts/reset-credits.tsx");
  const compactStart = cardSource.indexOf("function CompactLimits");
  const compactEnd = cardSource.indexOf("function CompactSkeleton");
  const compactSource = compactStart >= 0 && compactEnd > compactStart ? cardSource.slice(compactStart, compactEnd) : "";

  test("CompactLimits renders ResetCreditsDetail after a Separator and not reset-credit-summary", () => {
    expect(compactSource).toContain("lines.credits.length > 0");
    expect(compactSource).toContain("<Separator />");
    expect(compactSource).toContain("<ResetCreditsDetail account={account} />");
    expect(compactSource).not.toContain("reset-credit-summary");
    expect(compactSource).not.toContain("lines.compact");
  });

  test("renders no reset block when an account has no reset credits", () => {
    const emptyClaude = visibleResetLines({ limits: [limitRow("claude")] }, NOW);
    const zeroClaude = visibleResetLines({ limits: [limitRow("claude", { availableCount: 0, grants: [grant("g1", "full", 0)] })] }, NOW);
    const zeroCodex = visibleResetLines({ limits: [limitRow("codex", { availableCount: 0 })] }, NOW);
    expect(emptyClaude.credits).toEqual([]);
    expect(zeroClaude.credits).toEqual([]);
    expect(zeroCodex.credits).toEqual([]);
  });

  test("exposes expiry date and usable Claude reset credit for direct card rendering", () => {
    const endsAt = "2026-12-10T12:00:00Z";
    const lines = visibleResetLines({
      limits: [limitRow("claude", { availableCount: 1, grants: [grant("SYNTHETIC_FIXTURE-g1", "full", 1, { label: "Full reset", endsAt })] })],
    }, NOW);
    expect(lines.credits).toHaveLength(1);
    expect(lines.credits[0]!.endsAt).toBe(endsAt);
    expect(lines.credits[0]!.grant?.usableNow).toBe(true);
    expect(lines.credits[0]!.grant?.resetsLeft).toBe(1);
    expect(creditsSource).toContain("formatCreditExpiry(c.endsAt)");
    expect(creditsSource).toContain(">Use reset<");
  });

  test("exposes expiry date and usable Codex reset credit for direct card rendering", () => {
    const endsAt = "2026-12-12T18:30:00Z";
    const lines = visibleResetLines({
      limits: [limitRow("codex", {
        availableCount: 1,
        label: "Full reset",
        creditExpiries: [{ id: "SYNTHETIC_FIXTURE-c1", label: "Full reset", endsAt }],
      }, { gatewayManaged: true })],
    }, NOW);
    expect(lines.credits).toHaveLength(1);
    expect(lines.credits[0]!.left).toBe(1);
    expect(lines.credits[0]!.expiries).toEqual([{ id: "SYNTHETIC_FIXTURE-c1", label: "Full reset", endsAt }]);
    expect(creditsSource).toContain("formatCreditExpiry(credit.endsAt)");
    expect(creditsSource).toContain("canSpendCodexReset(c.result)");
  });
});
