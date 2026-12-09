import type { Identity, ToolConfig } from "../../identities/types.ts";
import { isBedrockIdentity } from "../../identities/aws-profile.ts";
import { isRetired } from "../../identities/retired.ts";
import { aisClaudeSwapLedgerPath } from "../../shared/ais-home.ts";
import { isSwapPool, poolsOf } from "../../identities/swap-pool.ts";
import { poolMemberModelUsage, type RecentMemberSplit } from "../claude-swap/attribution.ts";
import { stringFlag, type ParsedArgs } from "../args.ts";
import { CliUsageError } from "../errors.ts";
import { CLAUDE_CONFIG } from "../../identities/tool-configs.ts";
import { loadAll, TOOL_CONFIGS, toolConfigFromFlag } from "../identities/resolve-tool.ts";
import { runBatched } from "../limits/collect.ts";
import { fetchClaudeLimits } from "../limits/claude-limits.ts";
import { fetchCodexLimits } from "../limits/codex-limits.ts";
import { fetchKimiLimits } from "../limits/kimi-limits.ts";
import type { OverageInfo } from "../limits/types.ts";
import { fetchAwsBedrockUsage, AwsNoProfileMappedError, type RealCostInfo } from "./aws-bedrock-usage.ts";
import { OPENCODE_DEFAULT_PROFILE_IDENTITY, defaultOpencodeProfileDbPath, fetchOpencodeIdentityUsage, identityCredentialIndex, pickProviderAccount, readOpencodeProfileUsage, resolveOpencodeProfileIdentities, withoutEmptyProviders } from "./opencode-usage.ts";
import { fetchPiUsage } from "./pi-usage.ts";
import { foldJunkModels } from "../../shared/model-id.ts";
import { canonicalUsageProvider, providerForTool } from "./providers.ts";
import {
  mergeDailyTotals,
  runAisTokscaleExportInvocation,
  tokscaleInvocationFor,
  type AisTokscaleExportInvocation,
  type DailyTotals,
  type DailyUsage,
  type DateSpan,
  type TokscaleEntry,
  type TokscaleReport,
} from "./tokscale.ts";
import { fetchZaiUsage } from "./zai-usage.ts";

export interface UsageTarget {
  toolName: ToolConfig["toolName"];
  identity: Identity;
}

/** User-facing usage is provider-first. The wrapper/tool remains an input
 * concern on UsageTarget only; once local records have exposed the real
 * upstream, results from native clients and Pi merge by provider+identity. */
export interface UsageResult {
  provider: string;
  identity: Identity;
  /** Internal collection provenance; omitted from every public JSON result. */
  sourceTool?: ToolConfig["toolName"];
  /** Pi CLI adapters are covered by this native history when it is present. */
  nativeCoverageTool?: "claude" | "codex";
  /** Internal: a real failure from a source whose provider can't be named
   * (a multi-provider client's reader failed before attributing anything).
   * Never rendered as a provider TABLE row — a fabricated "Unattributed"
   * row is exactly the pseudo-provider output the provider-first rule
   * forbids — it surfaces only in the trailing Errors section under its
   * SOURCE label (the tool and identity). Omitted from every public JSON
   * result. */
  sourceOnlyError?: true;
  report?: TokscaleReport;
  error?: string;
  extraCost?: OverageInfo;
  /** AWS Bedrock only: REAL AWS-reported spend (Cost Explorer month-to-date
   * plus the enforced budget's limit/actual), deliberately separate from
   * report.totalCost, which is the LOCAL token-based estimate. Rendered as
   * a dimmed sub-row under the provider row, never in the EST. COST
   * column, and never labelled an estimate (see usage/aws-bedrock-usage.ts).
   */
  realCost?: RealCostInfo;
  dateSpan?: DateSpan;
  dailyUsage?: Record<string, number>;
  /** Exact per-day input/output/cache/messages/cost; absent when the source cannot split by day. */
  dailyTotals?: DailyTotals;
  /** AWS Bedrock only: REAL billed dollars per UTC day from Cost Explorer
   * (see usage/aws-bedrock-usage.ts). Deliberately separate from dailyUsage,
   * which is a TOKEN-typed dimension feeding the shared contribution graph —
   * mixing dollars into it would corrupt the scale for every other provider.
   */
  dailyCostUsd?: Record<string, number>;
  pending?: true;
  /** Internal candidate produced alongside the same Tokscale report process.
   * Snapshot code validates and promotes it before publishing the partition. */
  nativeBatchCandidate?: NativeBatchCandidate;
}

/** A staged native export batch. tokscaleConfigDir is the TOKSCALE_CONFIG_DIR
 * the exporting process ran with: its settings.json holds the bucket timezone
 * Tokscale keyed the batch's dates in, so daily figures derived from the
 * batch must use the same file. */
export interface NativeBatchCandidate {
  path: string;
  partitionId: string;
  tokscaleConfigDir?: string;
}

/** Every (tool, identity) pair to query, filtered by --tool and/or --identity.
 * Tools remain legitimate collection filters even though the output is
 * grouped and labelled by provider. */
export async function collectTargets(
  flags: ParsedArgs["flags"],
  configs: ToolConfig[] = Object.values(TOOL_CONFIGS),
  options: { includePools?: boolean } = {},
): Promise<UsageTarget[]> {
  const toolFilter = toolConfigFromFlag(flags);
  const identityFilter = stringFlag(flags, "identity");
  const targetConfigs = toolFilter ? [toolFilter] : configs;
  const loaded = await loadAll(targetConfigs);

  // Retired identities are kept: usage is historical, read from local data.
  const targets: UsageTarget[] = [];
  for (const { cfg, file } of loaded) {
    for (const identity of file.identities) {
      // A swap pool is not an account: its usage is folded into its members
      // (swapPoolUsageResults). Only the tokscale passthrough keeps its dir.
      if (isSwapPool(identity) && !options.includePools) continue;
      if (identityFilter && identity.name !== identityFilter && !(identity.aliases ?? []).includes(identityFilter)) continue;
      targets.push({ toolName: cfg.toolName, identity });
    }
  }

  if (identityFilter && targets.length === 0) {
    throw new CliUsageError(
      `No identity named "${identityFilter}" found${toolFilter ? ` in ${toolFilter.toolName}'s registry` : ""}.`,
    );
  }
  return targets;
}

/** Pending seed for a not-yet-resolved target. Multi-provider clients (pi,
 * opencode) get NO seed: their provider isn't known until their own source
 * resolves, and a placeholder under the tool's fallback label would render
 * a fake "Detecting providers"/"OpenCode" section — tool-shaped output the
 * provider-first views rule forbids. Returns undefined for those. codex
 * Bedrock-backed identities DO get a seed, stamped "aws-bedrock": their
 * provider is known cheaply and synchronously (config.toml probe), and a
 * pending "OpenAI" row over an AWS account would be that same fake label by
 * another route. */
export function pendingUsageResult(target: UsageTarget): UsageResult | undefined {
  if (target.toolName === "pi" || target.toolName === "opencode") return undefined;
  const provider =
    target.toolName === "codex" && isBedrockIdentity(target.identity) ? "aws-bedrock" : providerForTool(target.toolName);
  return { provider, identity: target.identity, sourceTool: target.toolName, pending: true };
}

function providerResult(target: UsageTarget, provider: string, fields: Omit<UsageResult, "provider" | "identity">, identity: Identity = target.identity): UsageResult {
  return { provider: canonicalUsageProvider(provider), identity, sourceTool: target.toolName, ...fields };
}

/** A real failure from a multi-provider source (pi/opencode) whose reader
 * failed before attributing any provider. Kept out of the provider table —
 * there is no honest provider to name and a fabricated "Unattributed" row
 * is tool-shaped noise — and surfaced only in the Errors footer under the
 * SOURCE label. */
function sourceErrorResult(target: UsageTarget, error: string): UsageResult {
  return { provider: "unattributed", identity: target.identity, sourceTool: target.toolName, sourceOnlyError: true, error };
}

/** The multi-provider clients: sources whose failures have no honest
 * provider-level row. */
function isMultiProviderSource(toolName: UsageTarget["toolName"]): boolean {
  return toolName === "pi" || toolName === "opencode";
}

/** Sources with nothing to report render no row in an unscoped report — the
 * view is provider/identity-first, and a "0 messages" or "no local data"
 * placeholder against a pseudo-provider label is noise, not information
 * (per-provider views rule). When the user asked about that source
 * specifically (`--tool=<t>`), the same condition becomes an explicit,
 * honest row instead of silence: they asked, so it must answer. */
export type UsageRowSuppression = { explicitTool: boolean };

async function runZaiUsage(target: UsageTarget, suppression: UsageRowSuppression): Promise<UsageResult[]> {
  const result = await fetchZaiUsage(target.identity).catch(() => undefined);
  if (!result) {
    return suppression.explicitTool ? [providerResult(target, "zai", { error: "no local Crush session data yet for this identity" })] : [];
  }
  const { dateSpan, ...report } = result;
  return [providerResult(target, "zai", { report, ...(dateSpan ? { dateSpan } : {}) })];
}

async function runPiUsage(target: UsageTarget, suppression: UsageRowSuppression): Promise<UsageResult[]> {
  try {
    const providers = await fetchPiUsage(target.identity);
    if (providers.length === 0) {
      return suppression.explicitTool ? [sourceErrorResult(target, "no local Pi provider usage yet for this identity")] : [];
    }
    const index = await identityCredentialIndex();
    const shown = withoutEmptyProviders(providers, suppression.explicitTool);
    return shown.map(({ provider, nativeCoverageTool, report, dateSpan, dailyUsage, dailyTotals }) =>
      providerResult(target, provider, { report, dateSpan, dailyUsage, dailyTotals, ...(nativeCoverageTool ? { nativeCoverageTool } : {}) }, pickProviderAccount(index, "pi", target.identity, canonicalUsageProvider(provider))),
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return [sourceErrorResult(target, `Could not read Pi usage: ${message}`)];
  }
}

async function fetchExtraCost(toolName: UsageTarget["toolName"], identity: Identity): Promise<OverageInfo | undefined> {
  switch (toolName) {
    case "claude":
      return (await fetchClaudeLimits(identity).catch(() => undefined))?.overage;
    case "codex":
      return (await fetchCodexLimits(identity).catch(() => undefined))?.overage;
    case "kimi":
      return (await fetchKimiLimits(identity).catch(() => undefined))?.overage;
    default:
      return undefined;
  }
}

function reportFromEntries(entries: TokscaleEntry[]): TokscaleReport {
  return entries.reduce<TokscaleReport>(
    (report, entry) => {
      report.entries.push(entry);
      report.totalInput += entry.input;
      report.totalOutput += entry.output;
      report.totalCacheRead += entry.cacheRead;
      report.totalCacheWrite += entry.cacheWrite;
      report.totalMessages += entry.messageCount;
      report.totalCost += entry.cost;
      return report;
    },
    { entries: [], totalInput: 0, totalOutput: 0, totalCacheRead: 0, totalCacheWrite: 0, totalMessages: 0, totalCost: 0 },
  );
}

/** Split tokscale output by its recorded upstream provider, never by the
 * wrapper that happened to produce the session file. A report with zero
 * entries (an identity registered but never used) renders no row unless the
 * user explicitly asked about this source — see UsageRowSuppression. */
export function providerReportsFromTokscale(target: UsageTarget, report: TokscaleReport, suppression: UsageRowSuppression = { explicitTool: false }): UsageResult[] {
  const fallback = providerForTool(target.toolName);
  if (report.entries.length === 0) {
    return suppression.explicitTool ? [providerResult(target, fallback, { report })] : [];
  }

  const groups = new Map<string, TokscaleEntry[]>();
  // Junk model ids (`<synthetic>`, `unknown`, empty) fold under one label; sums are unchanged.
  for (const entry of foldJunkModels(report.entries)) {
    const provider = canonicalUsageProvider(entry.provider || fallback);
    groups.set(provider, [...(groups.get(provider) ?? []), { ...entry, provider }]);
  }
  if (groups.size === 1) {
    const [provider, entries] = groups.entries().next().value!;
    return [providerResult(target, provider, { report: { ...report, entries } })];
  }
  return [...groups].map(([provider, entries]) => providerResult(target, provider, { report: reportFromEntries(entries) }));
}

/** Seams for tests: the remote lookups and tokscale subprocesses a usage run
 * would otherwise perform. Production passes none. */
export interface UsageRunDeps {
  fetchExtraCost?: typeof fetchExtraCost;
  fetchAwsBedrockUsage?: typeof fetchAwsBedrockUsage;
  runTokscale?: (target: UsageTarget, suppression: UsageRowSuppression) => Promise<UsageResult[]>;
  nativeExportForTarget?: (target: UsageTarget) => Promise<{
    invocation: AisTokscaleExportInvocation;
    path: string;
    partitionId: string;
  } | undefined>;
}

export async function runTokscaleForUsageTarget(target: UsageTarget, suppression: UsageRowSuppression, deps: UsageRunDeps = {}): Promise<UsageResult[]> {
  const fallbackProvider = providerForTool(target.toolName);
  const invocation = await tokscaleInvocationFor(target.toolName, target.identity);
  if (!invocation) {
    const error = "usage tracking is not supported for this source";
    return isMultiProviderSource(target.toolName) ? [sourceErrorResult(target, error)] : [providerResult(target, fallbackProvider, { error })];
  }

  try {
    // Reports come only from the AIS-patched native export. There is no
    // PATH/bunx Tokscale fallback: it would rescan every transcript without
    // the AIS cache.
    const nativeExport = await deps.nativeExportForTarget?.(target);
    if (!nativeExport) throw new Error("native-export-unavailable");
    const stdout = await runAisTokscaleExportInvocation(nativeExport.invocation);
    const results = providerReportsFromTokscale(target, JSON.parse(stdout) as TokscaleReport, suppression);
    const nativeBatchCandidate: NativeBatchCandidate = {
      path: nativeExport.path,
      partitionId: nativeExport.partitionId,
      ...(nativeExport.invocation.env.TOKSCALE_CONFIG_DIR ? { tokscaleConfigDir: nativeExport.invocation.env.TOKSCALE_CONFIG_DIR } : {}),
    };
    return results.map((result) => ({ ...result, nativeBatchCandidate }));
  } catch (err) {
    const message = err instanceof SyntaxError
      ? "Could not parse tokscale's --json output."
      : `Could not run tokscale: ${err instanceof Error ? err.message : String(err)}`;
    return isMultiProviderSource(target.toolName) ? [sourceErrorResult(target, message)] : [providerResult(target, fallbackProvider, { error: message })];
  }
}

/** OpenCode identities read their OWN opencode.db directly (exact
 * per-message provider attribution) instead of tokscale, whose opencode
 * client collapses multi-plan models into comma-joined pseudo-providers
 * ("opencode_go, zai_coding_plan") that fragment the report into a row per
 * spelling. Canonical provider keys keep one plan in one row.
 * Same shape as runPiUsage: per-provider
 * rows, nothing-to-report suppressed unless the source was asked for
 * explicitly, real read failures as source-only error rows. */
async function runOpencodeUsage(target: UsageTarget, suppression: UsageRowSuppression): Promise<UsageResult[]> {
  try {
    const providers = await fetchOpencodeIdentityUsage(target.identity);
    if (providers.length === 0) {
      return suppression.explicitTool ? [sourceErrorResult(target, "no local OpenCode provider usage yet for this identity")] : [];
    }
    const index = await identityCredentialIndex();
    return withoutEmptyProviders(providers, suppression.explicitTool).map(({ provider, report, dateSpan, dailyUsage, dailyTotals }) =>
      providerResult(target, provider, { report, ...(dateSpan ? { dateSpan } : {}), dailyUsage, dailyTotals }, pickProviderAccount(index, "opencode", target.identity, canonicalUsageProvider(provider))),
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return [sourceErrorResult(target, `Could not read OpenCode usage: ${message}`)];
  }
}

/** AWS Bedrock identities report LOCAL all-time tracking (tokens and
 * the token-based estimate) in the normal columns (the same shared readers
 * the spend guard uses, so both pathways reconcile per identity, though the report
 * covers the full history where the guard is month-to-date) while the
 * REAL AWS figures (Cost Explorer month-to-date, budget limit/actual) ride
 * separately in realCost for the real-cost sub-row. No tokscale (Bedrock
 * billing records carry no token counts and the guard's readers are the
 * reconciliation point), no extraCost probe (codex's rate-limit/overage
 * concepts don't exist on Bedrock; the budget-overage signal lives in `ais
 * limits`). No profile mapping = nothing to report unless the user asked
 * for this source explicitly; a malformed mapping stays an honest error
 * row, but a Cost Explorer failure no longer costs the row its local
 * figures: it degrades into realCost.error. */
async function runAwsBedrockUsage(
  target: UsageTarget,
  suppression: UsageRowSuppression,
  fetchBedrock: typeof fetchAwsBedrockUsage = fetchAwsBedrockUsage,
): Promise<UsageResult[]> {
  try {
    // A retired identity reports its LOCAL history only: no profile lookup,
    // Cost Explorer or Budgets call, so a deleted AWS profile or account
    // never turns into an error row.
    const { report, dateSpan, dailyUsage, dailyCostUsd, realCost } = await fetchBedrock(target.identity, {
      localTool: target.toolName,
      ...(isRetired(target.identity) ? { localOnly: true } : {}),
    });
    return [
      providerResult(target, "aws-bedrock", {
        report,
        realCost,
        ...(dateSpan ? { dateSpan } : {}),
        ...(dailyUsage ? { dailyUsage } : {}),
        ...(dailyCostUsd ? { dailyCostUsd } : {}),
      }),
    ];
  } catch (err) {
    if (err instanceof AwsNoProfileMappedError) {
      return suppression.explicitTool ? [providerResult(target, "aws-bedrock", { error: err.message })] : [];
    }
    const message = err instanceof Error ? err.message : String(err);
    return [providerResult(target, "aws-bedrock", { error: message })];
  }
}

async function runOne(target: UsageTarget, suppression: UsageRowSuppression, deps: UsageRunDeps = {}): Promise<UsageResult[]> {
  if (target.toolName === "codex" && isBedrockIdentity(target.identity)) {
    return runAwsBedrockUsage(target, suppression, deps.fetchAwsBedrockUsage);
  }
  if (target.toolName === "zai") return runZaiUsage(target, suppression);
  if (target.toolName === "pi") return runPiUsage(target, suppression);
  if (target.toolName === "opencode") return runOpencodeUsage(target, suppression);

  // claude, codex, grok and kimi report through the AIS-patched native
  // export. Their daily usage is derived from that export in snapshot.ts.
  const [results, extraCost] = await Promise.all([
    (deps.runTokscale ?? ((selected, rowSuppression) => runTokscaleForUsageTarget(selected, rowSuppression, deps)))(target, suppression),
    targetExtraCost(target, deps),
  ]);
  return attachExtraCost(target, results, extraCost);
}

/** The live extra-cost (overage) figure of a native-report target. Retired
 * identities keep local usage only: the probe is a live OAuth call against an
 * account whose credentials are gone. */
function targetExtraCost(target: UsageTarget, deps: UsageRunDeps): Promise<OverageInfo | undefined> {
  return isRetired(target.identity) ? Promise.resolve(undefined) : (deps.fetchExtraCost ?? fetchExtraCost)(target.toolName, target.identity);
}

function attachExtraCost(target: UsageTarget, results: UsageResult[], extraCost: OverageInfo | undefined): UsageResult[] {
  const primaryProvider = providerForTool(target.toolName);
  return results.map(({ extraCost: _stale, ...result }, index) => ({
    ...result,
    ...(extraCost && (result.provider === primaryProvider || (index === 0 && !results.some((r) => r.provider === primaryProvider)))
      ? { extraCost }
      : {}),
  }));
}

/** A native-report target's rows as `runOne` would return them, built from
 * the rows of its last export (its sources are unchanged) and a fresh
 * extra-cost probe, without running Tokscale. */
export async function reuseNativeReportRows(target: UsageTarget, rows: UsageResult[], deps: UsageRunDeps = {}): Promise<UsageResult[]> {
  // The stored rows carry the identity as it was then; a renamed label or
  // new aliases must show as an export would show them.
  return attachExtraCost(target, rows.map((row) => ({ ...row, identity: target.identity })), await targetExtraCost(target, deps));
}

function reportTokens(report: TokscaleReport | undefined): number {
  if (!report) return 0;
  return report.totalInput + report.totalOutput + report.totalCacheRead + report.totalCacheWrite;
}

function reportUsageWeight(result: UsageResult): number {
  const tokens = reportTokens(result.report);
  const cost = result.report?.totalCost ?? 0;
  return tokens > 0 ? tokens : cost;
}

function splitTotalByWeights(total: number, weights: readonly number[], unitScale = 1): number[] {
  if (weights.length === 0) return [];
  if (!Number.isFinite(total) || total <= 0) return weights.map(() => 0);
  const sum = weights.reduce((acc, w) => acc + (Number.isFinite(w) && w > 0 ? w : 0), 0);
  if (sum <= 0) return weights.map(() => 0);
  const scaled = Math.round(total * unitScale);
  if (scaled <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => (scaled * (Number.isFinite(w) && w > 0 ? w : 0)) / sum);
  const floors = exact.map((v) => Math.floor(v));
  const rem = scaled - floors.reduce((acc, v) => acc + v, 0);
  if (rem > 0) {
    const order = exact.map((v, i) => ({ i, frac: v - floors[i]! })).sort((a, b) => b.frac - a.frac || a.i - b.i);
    for (let k = 0; k < rem; k++) floors[order[k % order.length]!.i]! += 1;
  }
  return unitScale === 1 ? floors : floors.map((v) => v / unitScale);
}

/** Attaches one source's daily usage to its report rows. Single-row sources
 * receive the daily maps directly; multi-provider sources split daily usage
 * and daily totals proportionally across active provider rows so daily data
 * is never discarded. */
export function withDailyUsage(results: UsageResult[], daily: DailyUsage | undefined): UsageResult[] {
  if (!daily || results.length === 0) return results;
  if (results.length === 1) {
    return [{ ...results[0]!, dateSpan: daily.dateSpan, dailyUsage: daily.daily, dailyTotals: daily.totals }];
  }

  const activeIndices: number[] = [];
  for (let i = 0; i < results.length; i++) {
    if (reportUsageWeight(results[i]!) > 0) activeIndices.push(i);
  }
  if (activeIndices.length === 0) {
    const primaryTool = results.find((r) => r.sourceTool && r.sourceTool !== "pi" && r.sourceTool !== "opencode")?.sourceTool;
    const primaryProvider = primaryTool ? providerForTool(primaryTool) : undefined;
    const matchIndex = primaryProvider ? results.findIndex((r) => canonicalUsageProvider(r.provider) === primaryProvider) : -1;
    if (matchIndex < 0) return results;
    return results.map((r, i) =>
      i === matchIndex ? { ...r, dateSpan: daily.dateSpan, dailyUsage: daily.daily, dailyTotals: daily.totals } : r,
    );
  }
  if (activeIndices.length === 1) {
    const only = activeIndices[0]!;
    return results.map((r, i) =>
      i === only ? { ...r, dateSpan: daily.dateSpan, dailyUsage: daily.daily, dailyTotals: daily.totals } : r,
    );
  }

  const tokenWeights = activeIndices.map((i) => {
    const rep = results[i]!.report;
    const tok = reportTokens(rep);
    return tok > 0 ? tok : (rep?.totalCost ?? 0);
  });
  const fieldWeights = (pick: (rep: TokscaleReport) => number): number[] => {
    const raw = activeIndices.map((i) => {
      const rep = results[i]!.report;
      return rep ? Math.max(0, pick(rep)) : 0;
    });
    return raw.some((w) => w > 0) ? raw : tokenWeights;
  };
  const wIn = fieldWeights((r) => r.totalInput);
  const wOut = fieldWeights((r) => r.totalOutput);
  const wCr = fieldWeights((r) => r.totalCacheRead);
  const wCw = fieldWeights((r) => r.totalCacheWrite);
  const wMsg = fieldWeights((r) => r.totalMessages);
  const wCost = fieldWeights((r) => r.totalCost);

  const perActiveDaily: Array<Record<string, number>> = activeIndices.map(() => ({}));
  for (const [day, tokens] of Object.entries(daily.daily)) {
    const parts = splitTotalByWeights(tokens, tokenWeights, 1);
    for (let k = 0; k < activeIndices.length; k++) {
      if (parts[k]! > 0) perActiveDaily[k]![day] = parts[k]!;
    }
  }

  const perActiveTotals: Array<DailyTotals | undefined> = daily.totals ? activeIndices.map(() => ({})) : activeIndices.map(() => undefined);
  if (daily.totals) {
    for (const [day, v] of Object.entries(daily.totals)) {
      const pIn = splitTotalByWeights(v[0], wIn, 1);
      const pOut = splitTotalByWeights(v[1], wOut, 1);
      const pCr = splitTotalByWeights(v[2], wCr, 1);
      const pCw = splitTotalByWeights(v[3], wCw, 1);
      const pMsg = splitTotalByWeights(v[4], wMsg, 1);
      const pCost = splitTotalByWeights(v[5], wCost, 1_000_000);
      for (let k = 0; k < activeIndices.length; k++) {
        if (pIn[k]! + pOut[k]! + pCr[k]! + pCw[k]! + pMsg[k]! + pCost[k]! > 0) {
          perActiveTotals[k]![day] = [pIn[k]!, pOut[k]!, pCr[k]!, pCw[k]!, pMsg[k]!, pCost[k]!];
        }
      }
    }
  }

  const activeMap = new Map<number, number>(activeIndices.map((idx, k) => [idx, k]));
  return results.map((r, i) => {
    const k = activeMap.get(i);
    if (k === undefined) return r;
    const totals = perActiveTotals[k];
    return {
      ...r,
      dateSpan: daily.dateSpan,
      dailyUsage: perActiveDaily[k]!,
      ...(totals ? { dailyTotals: totals } : {}),
    };
  });
}

function mergeExtraCost(a: OverageInfo | undefined, b: OverageInfo | undefined): OverageInfo | undefined {
  if (!a) return b;
  if (!b) return a;
  if (a.active !== b.active) return a.active ? a : b;
  if (typeof a.spentUsd === "number" || typeof b.spentUsd === "number") return (a.spentUsd ?? -1) >= (b.spentUsd ?? -1) ? a : b;
  return a;
}

function mergeReports(a: TokscaleReport | undefined, b: TokscaleReport | undefined): TokscaleReport | undefined {
  if (!a) return b;
  if (!b) return a;
  return {
    entries: [...a.entries, ...b.entries],
    totalInput: a.totalInput + b.totalInput,
    totalOutput: a.totalOutput + b.totalOutput,
    totalCacheRead: a.totalCacheRead + b.totalCacheRead,
    totalCacheWrite: a.totalCacheWrite + b.totalCacheWrite,
    totalMessages: a.totalMessages + b.totalMessages,
    totalCost: a.totalCost + b.totalCost,
  };
}

/** Real AWS figures are ACCOUNT-level (Cost Explorer is queried per mapped
 * profile), so two merged rows carrying the same account's figure must not
 * have them summed: the larger figure wins. A figure-less info (a failed
 * query) only survives when it is all there is. */
function mergeRealCost(a: RealCostInfo | undefined, b: RealCostInfo | undefined): RealCostInfo | undefined {
  if (!a) return b;
  if (!b) return a;
  return (a.monthToDateUsd ?? -1) >= (b.monthToDateUsd ?? -1) ? a : b;
}

/** Merge the same provider+identity across native clients and Pi. */
export function aggregateUsageResults(results: UsageResult[]): UsageResult[] {
  const nativeCoverage = new Set(
    results
      .filter((result) => result.report && (result.sourceTool === "claude" || result.sourceTool === "codex"))
      .map((result) => `${result.sourceTool}\u0000${result.identity.name}`),
  );
  const grouped = new Map<string, UsageResult>();
  for (const result of results) {
    if (result.nativeCoverageTool && nativeCoverage.has(`${result.nativeCoverageTool}\u0000${result.identity.name}`)) continue;
    // Source-only failures never merge: each source's failure stays its own
    // Errors-footer line under its own source label, never folded into
    // another source's row (or into a provider group).
    if (result.sourceOnlyError) {
      grouped.set(`sourceOnlyError\u0000${result.sourceTool ?? ""}\u0000${result.identity.name}`, result);
      continue;
    }
    const provider = canonicalUsageProvider(result.provider);
    const key = `${provider}\u0000${result.identity.name}`;
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, { ...result, provider });
      continue;
    }

    const dailyUsage = { ...(existing.dailyUsage ?? {}) };
    for (const [day, tokens] of Object.entries(result.dailyUsage ?? {})) dailyUsage[day] = (dailyUsage[day] ?? 0) + tokens;
    // Keep dailyTotals only when every non-empty merged source supplies them;
    // downstream snapshot/history consumers treat non-empty dailyTotals as 100% daily coverage.
    const existingHasDailyTotals = Boolean(existing.dailyTotals && Object.keys(existing.dailyTotals).length > 0);
    const resultHasDailyTotals = Boolean(result.dailyTotals && Object.keys(result.dailyTotals).length > 0);
    const existingHasUsage = reportUsageWeight(existing) > 0;
    const resultHasUsage = reportUsageWeight(result) > 0;
    let dailyTotals: DailyTotals | undefined;
    if (existingHasDailyTotals && resultHasDailyTotals) {
      dailyTotals = mergeDailyTotals(existing.dailyTotals, result.dailyTotals);
    } else if (existingHasDailyTotals && !resultHasUsage) {
      dailyTotals = existing.dailyTotals;
    } else if (resultHasDailyTotals && !existingHasUsage) {
      dailyTotals = result.dailyTotals;
    }
    let dateSpan: DateSpan | undefined;
    if (existing.dateSpan && result.dateSpan) {
      dateSpan = {
        firstMs: Math.min(existing.dateSpan.firstMs, result.dateSpan.firstMs),
        lastMs: Math.max(existing.dateSpan.lastMs, result.dateSpan.lastMs),
      };
    } else if (existing.dateSpan) {
      if (reportUsageWeight(existing) >= reportUsageWeight(result)) dateSpan = existing.dateSpan;
    } else if (result.dateSpan) {
      if (reportUsageWeight(result) >= reportUsageWeight(existing)) dateSpan = result.dateSpan;
    }
    const errors = [...new Set([existing.error, result.error].filter((v): v is string => Boolean(v)))];
    const report = mergeReports(existing.report, result.report);
    const extraCost = mergeExtraCost(existing.extraCost, result.extraCost);
    const realCost = mergeRealCost(existing.realCost, result.realCost);

    grouped.set(key, {
      provider,
      identity: existing.identity,
      ...(report ? { report } : {}),
      ...(errors.length ? { error: errors.join("; ") } : {}),
      ...(extraCost ? { extraCost } : {}),
      ...(realCost ? { realCost } : {}),
      ...(dateSpan ? { dateSpan } : {}),
      ...(Object.keys(dailyUsage).length ? { dailyUsage } : {}),
      ...(dailyTotals ? { dailyTotals } : {}),
      ...(existing.pending && result.pending ? { pending: true as const } : {}),
    });
  }
  return [...grouped.values()];
}

// No shared per-target timeout: concurrent history scans contend for disk,
// so a fixed deadline here can discard valid results. Tokscale subprocesses
// have their own timeout in tokscale.ts.

/** Ceiling on targets fetched at once. Every non-zai/pi target spawns a
 * tokscale child scanning that identity's whole history. A bounded pool
 * reduces disk contention, matches limits's own fan-out cap, and lets the
 * live render fill in as results arrive. */
export const USAGE_MAX_CONCURRENT = 6;

export async function runUsageQueryForTargets(
  targets: UsageTarget[],
  options: {
    explicitTool?: boolean;
    onItemDone?: (index: number, results: UsageResult[]) => unknown;
    deps?: UsageRunDeps;
    /** A target that throws becomes a source-error row instead of rejecting
     * the run while other targets are still in flight (the snapshot
     * collector must not have work running after its cycle returns). */
    settleEachTarget?: boolean;
  } = {},
): Promise<UsageResult[]> {
  const suppression: UsageRowSuppression = { explicitTool: options.explicitTool ?? false };
  const one = options.settleEachTarget
    ? async (target: UsageTarget): Promise<UsageResult[]> => {
      try {
        return await runOne(target, suppression, options.deps);
      } catch (error) {
        logUsageSourceFailure(`${target.toolName}:${target.identity.name} run`, error);
        return [{ provider: "unattributed", identity: target.identity, sourceOnlyError: true, error: "source-error" }];
      }
    }
    : (target: UsageTarget) => runOne(target, suppression, options.deps);
  return runBatched(targets, USAGE_MAX_CONCURRENT, one, options.onItemDone)
    .then((batches) => aggregateUsageResults(batches.flat()));
}

/** When the default opencode profile contributes to a report: it is the
 * user's own unscoped opencode usage, so it belongs whenever identities
 * aren't being filtered, and whenever the query is scoped to opencode at
 * all — not when scoped to some other tool's registry. */
export function shouldIncludeDefaultOpencodeProfile(flags: ParsedArgs["flags"]): boolean {
  if (stringFlag(flags, "identity") !== undefined) return false;
  const toolFilter = toolConfigFromFlag(flags);
  return !toolFilter || toolFilter.toolName === "opencode";
}

/** Raw (pre-aggregation) per-provider rows for the default opencode
 * profile. Each provider's usage is attributed to the AIS identity whose
 * credential matches the profile's key — the key identifies the account,
 * and the account identifies the identity. The synthetic
 * "default" identity is the fallback only for providers no identity can
 * claim. Read failures are real failures: source-only error rows, never
 * fabricated provider rows. */
export async function defaultOpencodeProfileUsageResults(): Promise<UsageResult[]> {
  const fallbackIdentity: Identity = { ...OPENCODE_DEFAULT_PROFILE_IDENTITY, configDir: defaultOpencodeProfileDbPath() };
  const [outcome, profileIdentities] = await Promise.all([
    readOpencodeProfileUsage(defaultOpencodeProfileDbPath()),
    resolveOpencodeProfileIdentities(),
  ]);
  if (outcome.kind === "absent") return [];
  if (outcome.kind === "error") {
    return [{ provider: "unattributed", identity: fallbackIdentity, sourceTool: "opencode", sourceOnlyError: true, error: `Could not read the default OpenCode profile: ${outcome.message}` }];
  }
  return outcome.providers.map(({ provider, report, dateSpan, dailyUsage, dailyTotals }) => ({
    provider: canonicalUsageProvider(provider),
    identity: profileIdentities.get(canonicalUsageProvider(provider)) ?? fallbackIdentity,
    sourceTool: "opencode" as const,
    report,
    dateSpan,
    dailyUsage,
    dailyTotals,
  }));
}

/** Per-day totals for a pool member. Cost per day is the list-price estimate of that day's
 * messages, rescaled per model so the days sum to the cost the member's report carries. */
function poolDailyTotals(usage: { entries: TokscaleEntry[]; dailyByModel: Record<string, DailyTotals> }): DailyTotals {
  const totals: DailyTotals = {};
  for (const [model, days] of Object.entries(usage.dailyByModel)) {
    const reported = usage.entries.find((e) => e.model === model)?.cost ?? 0;
    const estimated = Object.values(days).reduce((sum, v) => sum + v[5], 0);
    const factor = estimated > 0 ? reported / estimated : 0;
    for (const [day, v] of Object.entries(days)) {
      const row = (totals[day] ??= [0, 0, 0, 0, 0, 0]);
      for (let i = 0; i < 5; i++) row[i]! += v[i]!;
      row[5]! += v[5]! * factor;
    }
  }
  return totals;
}

/** The snapshot only persists a safe category ("source-error"), so the reason a source failed
 * would otherwise be lost. Log it to stderr (the service journal) instead. */
export function logUsageSourceFailure(source: string, reason: unknown): void {
  const detail = reason instanceof Error ? (reason.stack ?? reason.message) : String(reason ?? "unknown");
  console.warn(`Usage source failed: ${source}: ${detail}`);
}

/** Usage of every claude swap pool, charged to the member accounts that were
 * active (per the swap ledger) — a pool is not an account and gets no row.
 * Respects --tool / --identity (matched against the member). */
export async function swapPoolUsageResults(
  flags: ParsedArgs["flags"],
  ledgerPath: string = aisClaudeSwapLedgerPath(),
  tokscaleForPool: (target: UsageTarget, suppression: UsageRowSuppression) => Promise<UsageResult[]>,
  onPoolDone?: (pool: Identity, results: UsageResult[], failed?: boolean, nativeBatchCandidate?: UsageResult["nativeBatchCandidate"]) => void | Promise<void>,
  includePoolNames?: ReadonlySet<string>,
  onPoolWindow?: (pool: Identity, members: RecentMemberSplit) => void,
): Promise<UsageResult[]> {
  const toolFilter = toolConfigFromFlag(flags);
  if (toolFilter && toolFilter.toolName !== "claude") return [];
  const identityFilter = stringFlag(flags, "identity");
  const [{ file }] = await loadAll([CLAUDE_CONFIG]);
  const results: UsageResult[] = [];
  for (const pool of poolsOf(file)) {
    if (includePoolNames && !includePoolNames.has(pool.name)) continue;
    const poolStart = results.length;
    try {
    const members = pool.swapPool.accounts.map((name) => file.identities.find((i) => i.name === name)).filter((i): i is Identity => i !== undefined);
    const usages = await poolMemberModelUsage(pool, members, ledgerPath, onPoolWindow ? { onRecentSplit: (split) => onPoolWindow(pool, split) } : {});
    // Cost: the pool's tokscale per-model cost, split by each member's token share
    // of that model (the transcripts carry no cost). Models tokscale did not
    // report keep the list-price estimate.
    const poolCost = new Map<string, number>();
    const modelTokens = new Map<string, number>();
    const tokens = (e: TokscaleEntry) => e.input + e.output + e.cacheRead + e.cacheWrite;
    let nativeBatchCandidate: UsageResult["nativeBatchCandidate"];
    const poolSourceResults = await tokscaleForPool({ toolName: "claude", identity: pool }, { explicitTool: false });
    const sourceFailure = poolSourceResults.find((result) => result.error || result.sourceOnlyError);
    if (sourceFailure) {
      logUsageSourceFailure(`pool ${pool.name} tokscale`, sourceFailure.error);
      await onPoolDone?.(pool, [], true);
      continue;
    }
    for (const result of poolSourceResults) {
      nativeBatchCandidate ??= result.nativeBatchCandidate;
      for (const e of result.report?.entries ?? []) poolCost.set(e.model, (poolCost.get(e.model) ?? 0) + e.cost);
    }
    for (const usage of usages) for (const e of usage.entries) modelTokens.set(e.model, (modelTokens.get(e.model) ?? 0) + tokens(e));
    for (const usage of usages) {
      for (const e of usage.entries) {
        const total = modelTokens.get(e.model) ?? 0;
        if (poolCost.has(e.model) && total > 0) e.cost = poolCost.get(e.model)! * (tokens(e) / total);
      }
    }
    for (const usage of usages) {
      const identity =
        members.find((m) => m.name === usage.member) ??
        { name: `${pool.name} (unattributed)`, label: `${pool.name} (unattributed)`, configDir: pool.configDir };
      if (identityFilter && identity.name !== identityFilter && !(identity.aliases ?? []).includes(identityFilter)) continue;
      results.push({
        provider: "anthropic",
        identity,
        sourceTool: "claude",
        report: reportFromEntries(usage.entries),
        dateSpan: { firstMs: usage.firstMs, lastMs: usage.lastMs },
        dailyUsage: usage.dailyUsage,
        dailyTotals: poolDailyTotals(usage),
      });
    }
    await onPoolDone?.(pool, results.slice(poolStart), undefined, nativeBatchCandidate);
    } catch (error) {
      logUsageSourceFailure(`pool ${pool.name} attribution`, error);
      await onPoolDone?.(pool, [], true);
    }
  }
  return results;
}

/** JSON follows the same provider-first contract as the table. Client/tool
 * provenance is removed from model entries; provider and model remain. */
export function usageResultsForJson(results: UsageResult[]): unknown[] {
  return results.map(({ pending: _pending, sourceTool: _sourceTool, nativeCoverageTool: _nativeCoverageTool, sourceOnlyError: _sourceOnlyError, ...result }) => ({
    ...result,
    ...(result.report
      ? { report: { ...result.report, entries: result.report.entries.map(({ client: _client, ...entry }) => entry) } }
      : {}),
  }));
}
