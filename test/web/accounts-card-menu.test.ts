import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { reauthenticationMethod } from "../../apps/web/src/features/accounts/model.ts";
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
  });

  test("allows gateway-only accounts with an identity row to Edit, Retire/Unretire, and Delete while gating wrapped-only items", () => {
    expect(menuSource).toContain("if (!identity) return null;");
    expect(menuSource).not.toContain("if (!wrapped) return null;");
    expect(menuSource).toContain("Edit details");
    expect(menuSource).toContain("Retire identity...");
    expect(menuSource).toContain("Unretire");
    expect(menuSource).toContain("Delete identity...");
    // Wrapped-only items are gated inside `{wrapped ? (...) : null}`.
    const wrappedBlockStart = menuSource.indexOf("{wrapped ? (");
    const wrappedBlockEnd = menuSource.indexOf(") : null}", wrappedBlockStart);
    expect(wrappedBlockStart).toBeGreaterThan(-1);
    expect(wrappedBlockEnd).toBeGreaterThan(wrappedBlockStart);
    const wrappedBlock = menuSource.slice(wrappedBlockStart, wrappedBlockEnd);
    expect(wrappedBlock).toContain("Directory patterns...");
    expect(wrappedBlock).toContain("Aliases...");
  });

  test("LoginActions does not slice away secondary fix actions", () => {
    const loginStart = actionsSource.indexOf("export function LoginActions");
    const loginSource = loginStart >= 0 && menuStart > loginStart ? actionsSource.slice(loginStart, menuStart) : "";
    expect(loginSource).not.toContain("actions.slice(0, 1)");
    expect(loginSource).toContain("actions.map(");
  });
});

describe("Compact AccountCard reset credits and alerts", () => {
  const cardSource = readWeb("features/accounts/account-card.tsx");
  const creditsSource = readWeb("features/accounts/reset-credits.tsx");
  const extrasStart = cardSource.indexOf("function CompactRowExtras");
  const compactStart = cardSource.indexOf("function CompactLimits");
  const compactEnd = cardSource.indexOf("function CompactSkeleton");
  const compactSource = extrasStart >= 0 && compactEnd > extrasStart ? cardSource.slice(extrasStart, compactEnd) : "";
  const accountCardStart = cardSource.indexOf("export function AccountCard(");
  const accountCardEnd = cardSource.indexOf("function AccountCardSkeleton");
  const accountCardSource = accountCardStart >= 0 && accountCardEnd > accountCardStart ? cardSource.slice(accountCardStart, accountCardEnd) : "";

  test("ResetLogLink is gated to claude and codex accounts only", () => {
    expect(accountCardSource).toContain('account.provider === "claude" || account.provider === "codex" ? <ResetLogLink identity={account.name} /> : null');
  });

  test("CompactLimits renders ResetCreditsDetail, overage, holds, notes, extraUsage, cached error, and lastClaim when present", () => {
    expect(compactStart).toBeGreaterThan(extrasStart);
    expect(compactSource).toContain("lines.credits.length > 0");
    expect(compactSource).toContain("<Separator />");
    expect(compactSource).toContain("<ResetCreditsDetail account={account} />");
    expect(compactSource).toContain("<OverageBlock overage={overage} />");
    expect(compactSource).toContain("<HoldList holds={holds} />");
    expect(compactSource).toContain('data-slot="limits-note"');
    expect(compactSource).toContain("creditsNote(codexExtra)");
    expect(compactSource).toContain("geminiExtra.label");
    expect(compactSource).toContain('result.status === "cached" && result.error');
    expect(compactSource).toContain("<AutoResetMemberClaim claim={lines.lastClaim} />");
    expect(compactSource).not.toContain("reset-credit-summary");
    expect(compactSource).not.toContain("lines.compact");
  });

  test("compact AccountCard shows AccountWarnings, auth.error and login actions regardless of status", () => {
    expect(accountCardSource).toContain("<AccountWarnings account={account.accountInfo} />");
    expect(accountCardSource).toContain('data-slot="auth-error"');
    expect(accountCardSource).toContain('{compact ? <LoginActions account={account} align="end" /> : null}');
  });

  test("reauthentication uses the provider login or key dialog even without a status result", () => {
    for (const provider of ["claude", "codex", "kimi", "grok", "pi", "opencode"]) {
      expect(reauthenticationMethod(provider)).toBe("login");
    }
    for (const provider of ["gemini", "subq", "grokbuild", "bedrock", "zai"]) {
      expect(reauthenticationMethod(provider)).toBe(provider);
    }
    for (const provider of ["localllm", "basalt", "unknown"]) {
      expect(reauthenticationMethod(provider)).toBeNull();
    }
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

describe("ProviderView sticky provider section headers", () => {
  const viewsSource = readWeb("features/accounts/views.tsx");
  const appShellSource = readWeb("components/layout/app-shell.tsx");
  const providerStart = viewsSource.indexOf("export function ProviderView");
  const providerEnd = viewsSource.indexOf("export function IdentityView");
  const providerSource = providerStart >= 0 && providerEnd > providerStart ? viewsSource.slice(providerStart, providerEnd) : "";

  test("renders each provider section header sticky underneath the h-14 top bar with label, count badge, and Refresh all button", () => {
    expect(providerStart).toBeGreaterThan(-1);
    const headerMatch = providerSource.match(/<div[\s\S]*?data-slot="provider-section-header"[\s\S]*?>/);
    expect(headerMatch).not.toBeNull();
    const headerTag = headerMatch![0];
    expect(headerTag).toContain("sticky");
    expect(headerTag).toContain("top-14");
    expect(headerTag).toContain("z-30");
    expect(headerTag).toContain("min-w-0");

    expect(providerSource).toContain("<ProviderLabel provider={section.provider}");
    expect(providerSource).toContain('<Badge variant="muted" className="shrink-0">{section.count}</Badge>');
    expect(providerSource).toContain('text="Refresh all"');
    expect(providerSource).toContain("label={`Refresh all ${section.provider} limits`}");
  });

  test("keeps TopBar at h-14 sticky top-0 z-40 and avoids overflow-hidden on non-fullBleed AppShell ancestors", () => {
    expect(appShellSource).toContain("sticky top-0 z-40 flex h-14");
    expect(appShellSource).toContain('fullBleed ? "h-dvh overflow-hidden" : "min-h-full"');
    expect(appShellSource).toContain('fullBleed && "overflow-hidden"');
    expect(appShellSource).toContain('fullBleed ? "flex min-h-0 flex-col overflow-hidden p-0" : "p-4 md:p-6"');
  });

  test("matches ViewSkeleton header height and border to ProviderView", () => {
    const skeletonStart = viewsSource.indexOf("export function ViewSkeleton");
    const skeletonEnd = viewsSource.indexOf("function AccountGrid");
    const skeletonSource = skeletonStart >= 0 && skeletonEnd > skeletonStart ? viewsSource.slice(skeletonStart, skeletonEnd) : "";
    expect(skeletonSource).toContain("min-h-8");
    expect(skeletonSource).toContain("border-b border-border/60");
    expect(skeletonSource).toContain("py-2");
  });
});
