import { recordAdapterFor } from "../../identities/pool/record-adapter.ts";
import type { Identity, ToolConfig } from "../../identities/types.ts";
import { stringFlag, type ParsedArgs } from "../args.ts";
import { isRetired } from "../../identities/retired.ts";
import { CliUsageError } from "../errors.ts";
import { loadAll, TOOL_CONFIGS, toolConfigFromFlag } from "../identities/resolve-tool.ts";
import { canonicalUsageProvider, providerForTool } from "../usage/providers.ts";
import { fetchAliLimits } from "./ali-limits.ts";
import { fetchAwsBedrockLimits } from "./aws-bedrock-limits.ts";
import { fetchClaudeLimits } from "./claude-limits.ts";
import { fetchCodexLimits } from "./codex-limits.ts";
import { fetchGrokLimits, fetchGrokLimitsFromLog } from "./grok-limits.ts";
import { fetchGeminiLimits } from "./gemini-limits.ts";
import { fetchKimiLimits } from "./kimi-limits.ts";
import { fetchOpencodeLimits, pendingOpencodeProviders } from "./opencode-limits.ts";
import { fetchPiLimits, pendingPiProviders } from "./pi-limits.ts";
import { fetchZaiLimits } from "./zai-limits.ts";
import { isBedrockIdentity } from "../../identities/aws-profile.ts";
import { canonicalPool, isSwapPool, poolsOf } from "../../identities/pool/swap-pool.ts";
import { annotateWithSpendGuard } from "../../spend/annotate.ts";
import { loadSpendGuardConfig } from "../../spend/config.ts";
import { loadSpendGuardCache } from "../../spend/cache.ts";
import type { FetchedLimitResult, LimitsToolName, ToolLimitResult } from "./types.ts";

export interface LimitTarget {
  toolName: LimitsToolName;
  identity: Identity;
}

/** `--tool=gemini`: Google One AI Ultra. It has no wrapper or registry, so it is not one of the tool configs (gemini-limits.ts). */
export const isGeminiToolFlag = (flags: ParsedArgs["flags"]): boolean => stringFlag(flags, "tool") === "gemini";

/** The one gateway target of Google One AI, or undefined when this query is not for it (another tool, or a named identity without `--tool=gemini`). */
export function geminiLimitTarget(identityFilter: string | undefined, flags: ParsedArgs["flags"], defaultScan = true): LimitTarget | undefined {
  const geminiOnly = isGeminiToolFlag(flags);
  const scanAll = defaultScan && stringFlag(flags, "tool") === undefined && !identityFilter;
  return geminiOnly || scanAll ? { toolName: "gemini", identity: { name: identityFilter ?? "*", label: "Google One AI", configDir: "" } } : undefined;
}

/** True when the user named one tool or source with `--tool=` (a wrapped tool or gemini). */
export const explicitLimitsTool = (flags: ParsedArgs["flags"]): boolean => isGeminiToolFlag(flags) || toolConfigFromFlag(flags) !== undefined;

// Partial, not a full Record: ToolConfig["toolName"]'s union can grow (e.g. a
// tool added to the identities registry before its own limits fetcher exists
// yet) without this failing to compile — fetchTarget below reports
// "unavailable" for any tool with no entry here instead of assuming
// exhaustive coverage. Mirrors doctor/collect.ts's PROBES. zai's own live
// fetcher (zai-limits.ts) hits Z.ai's quota API directly with the key stored
// in that identity's crush.json — nothing to do with Crush's own (still
// uninvestigated) session storage format. ali's fetcher (ali-limits.ts) is
// the odd one out: the Token plan has no API-key quota endpoint at all, so
// it hits Alibaba's OneConsole gateway with a pasted console cookie.
//
// A fetcher returns ONE RESULT PER PROVIDER, not per tool — the views are
// provider-first, and the multi-provider clients (pi, opencode) legitimately
// answer for several providers from one identity (see pi-limits.ts). The six
// 1:1 tools wrap their single-result fetcher via `singleToolFetcher`, which
// stamps the result's provider from the tool; pi/opencode stamp each
// result's provider themselves because only they know which upstream each
// answer came from. `explicitTool` threads the `ais limits --tool=<t>` signal
// down so a source with nothing to report can still say so honestly when the
// user asked about that source specifically (unscoped reports just omit
// nothing-to-report sources — same rule as the usage pipeline).
type LimitFetcher = (identity: Identity, explicitTool: boolean) => Promise<ToolLimitResult[]>;

function singleToolFetcher(
  fetch: (identity: Identity) => Promise<FetchedLimitResult>,
  toolName: ToolConfig["toolName"],
): LimitFetcher {
  return async (identity) => [{ ...(await fetch(identity)), provider: providerForTool(toolName) }];
}

const FETCHERS: Partial<Record<ToolConfig["toolName"], LimitFetcher>> = {
  claude: singleToolFetcher(fetchClaudeLimits, "claude"),
  codex: fetchCodexLimitsForIdentity,
  grok: singleToolFetcher((identity) => fetchGrokLimits(identity), "grok"),
  kimi: singleToolFetcher(fetchKimiLimits, "kimi"),
  zai: singleToolFetcher(fetchZaiLimits, "zai"),
  ali: singleToolFetcher(fetchAliLimits, "ali"),
  pi: fetchPiLimits,
  opencode: fetchOpencodeLimits,
};

/** codex is a 1:1 tool whose PROVIDER varies per identity: a regular codex
 * identity answers for OpenAI (singleToolFetcher's stamp), but an AWS
 * Bedrock-backed one (config.toml model_provider = "amazon-bedrock") answers
 * for AWS Bedrock via AWS Budgets instead — the same routing the usage
 * pipeline does in usage/run.ts's runOne. The Bedrock fetcher follows the
 * multi-provider-adapter shape (constructs full ToolLimitResults, stamps
 * provider itself, may return []) because providerForTool(codex) is "openai",
 * which these results are not. */
async function fetchCodexLimitsForIdentity(identity: Identity, explicitTool: boolean): Promise<ToolLimitResult[]> {
  if (isBedrockIdentity(identity)) return fetchAwsBedrockLimits(identity, explicitTool);
  return [{ ...(await fetchCodexLimits(identity)), provider: providerForTool("codex") }];
}

/** Same shape/rules as usage/run.ts's collectTargets, except the identity
 * filter is a positional (`ais limits <identity>`), not `--identity=` —
 * matches the CLI surface actually presented to the user, not usage's own
 * flag convention. An identity that exists in more than one registry (a real
 * case) is not an error here — a report showing that identity's claude AND
 * codex limits side by side is the point. `configs` defaults to the real
 * TOOL_CONFIGS, only overridden by tests. */
export async function collectLimitTargets(
  identityFilter: string | undefined,
  flags: ParsedArgs["flags"],
  configs?: ToolConfig[],
): Promise<LimitTarget[]> {
  const allConfigs = configs ?? Object.values(TOOL_CONFIGS);
  const geminiOnly = isGeminiToolFlag(flags);
  const toolFilter = geminiOnly ? undefined : toolConfigFromFlag(flags);
  const targetConfigs = geminiOnly ? [] : toolFilter ? [toolFilter] : allConfigs;
  const loaded = await loadAll(targetConfigs);

  // Retired identities are never probed: no live provider or subprocess call.
  const targets: LimitTarget[] = [];
  let skippedRetired: string | undefined;
  for (const { cfg, file } of loaded) {
    // A legacy/sync duplicate pool record (same configDir as an earlier pool)
    // is not a separate target: the canonical record answers for it.
    const canonicalPools = new Set(poolsOf(file).map((p) => p.name));
    for (const identity of file.identities) {
      if (identityFilter && identity.name !== identityFilter && !(identity.aliases ?? []).includes(identityFilter)) {
        continue;
      }
      if (isRetired(identity)) {
        skippedRetired ??= identity.name;
        continue;
      }
      // A record-only pool (grok, opencode, zai) holds no login: its members are probed on their own.
      if (isSwapPool(identity) && recordAdapterFor(cfg.toolName) !== undefined) continue;
      if (isSwapPool(identity) && !canonicalPools.has(identity.name)) {
        // The filter may have named the duplicate: the canonical record stands in for it.
        const canonical = canonicalPool(file, identity);
        if (!targets.some((t) => t.toolName === cfg.toolName && t.identity.name === canonical.name)) {
          targets.push({ toolName: cfg.toolName, identity: canonical });
        }
        continue;
      }
      targets.push({ toolName: cfg.toolName, identity });
    }
  }

  // Google One AI Ultra is read from the gateway: one target answers for every login it holds. A named identity is looked up in the
  // wrapped tools' registries only, unless `--tool=gemini` names this source.
  // Only the real scan adds it: a caller that passes its own tool configs (tests, one registry) asks for those tools alone.
  const gemini = geminiLimitTarget(identityFilter, flags, configs === undefined);
  if (gemini) targets.push(gemini);

  if (identityFilter && targets.length === 0 && skippedRetired) {
    throw new CliUsageError(
      `Identity "${skippedRetired}" is retired, so limits cannot be queried. Run "ais identities unretire ${skippedRetired}" to restore it.`,
    );
  }
  if (identityFilter && targets.length === 0) {
    throw new CliUsageError(
      `No identity named "${identityFilter}" found${toolFilter ? ` in ${toolFilter.toolName}'s registry` : ""}.`,
    );
  }
  return targets;
}

/** The multi-provider clients. Their limits come from per-provider adapters
 * that only learn which providers an identity answers for by reading that
 * identity's own auth store — so there is no meaningful tool-shaped
 * placeholder row for them anywhere in the pipeline: not a pending seed
 * (it would render a fake "Detecting providers"/"OpenCode" section), not a
 * cached-mode row (it would do the same). Unscoped, they render nothing
 * until their real per-provider results land; an explicit --tool= still
 * gets an honest row. */
const MULTI_PROVIDER_TOOLS: ReadonlySet<LimitsToolName> = new Set(["pi", "opencode"]);

/** Seeds placeholder results for a not-yet-fetched target — what
 * limits/dispatch.ts's plain live render and limits/watch.ts's `--watch`
 * loop both use to give report.ts's "pending" spinner row something to
 * render for a target before its own fetch has resolved. 1:1 tools get one
 * row. Multi-provider clients (pi, opencode) get one row per provider the
 * fetch will answer for, found by a cheap local auth-store read (no
 * network), so provider sections and their order are fixed from the first
 * frame; with none fetchable they seed nothing, as a tool-shaped
 * placeholder would render a fake section. codex Bedrock-backed identities
 * are stamped "aws-bedrock" — a pending "OpenAI" spinner over an identity
 * whose provider is AWS would be the wrong label (detection is a cheap sync
 * config.toml read). */
export async function pendingLimitResult(target: LimitTarget): Promise<ToolLimitResult[]> {
  const { toolName, identity } = target;
  // One gateway read answers for every Google One AI login: its rows appear when the read lands, so no placeholder row is shown.
  if (toolName === "gemini") return [];
  if (MULTI_PROVIDER_TOOLS.has(toolName)) {
    const providers = toolName === "pi" ? await pendingPiProviders(identity) : await pendingOpencodeProviders(identity);
    return providers.map((provider) => ({ toolName, provider, identity, windows: [], status: "pending" as const }));
  }
  const provider = toolName === "codex" && isBedrockIdentity(identity) ? "aws-bedrock" : providerForTool(toolName);
  return [{ toolName, provider, identity, windows: [], status: "pending" }];
}

/** Grok under `--cached` is the local log-scrape only (see cachedResults),
 * never a spawn. Claude,
 * Codex, Kimi, zai, and ali have no offline cache in this version — under
 * `--cached` they report "unavailable" honestly rather than silently
 * falling back to a live call. */
function unavailableCached(target: LimitTarget): ToolLimitResult {
  return {
    toolName: target.toolName,
    provider:
      target.toolName === "codex" && isBedrockIdentity(target.identity) ? "aws-bedrock" : providerForTool(target.toolName),
    identity: target.identity,
    windows: [],
    status: "unavailable",
    error: "cached data not available for this tool (no offline cache implemented yet) — omit --cached to fetch live",
  };
}

/** Cached-mode results for one target. The multi-provider clients have no
 * offline cache AND no honest tool-level provider label, so they render
 * nothing unscoped — a placeholder section ("Detecting providers",
 * "OpenCode") would be exactly the tool-shaped output the provider-first
 * views rule forbids. An explicit --tool= still gets the honest row. */
function cachedResults(target: LimitTarget, explicitTool: boolean): ToolLimitResult[] | Promise<ToolLimitResult[]> {
  if (target.toolName === "gemini") {
    return explicitTool ? [{ toolName: "gemini", provider: "google", identity: target.identity, windows: [], status: "unavailable", error: "cached data not available for Google One AI (it is read from the gateway) - omit --cached to fetch live" }] : [];
  }
  if (MULTI_PROVIDER_TOOLS.has(target.toolName)) {
    return explicitTool
      ? [
          {
            toolName: target.toolName,
            provider: "unattributed",
            identity: target.identity,
            windows: [],
            status: "unavailable",
            error: "cached data not available for this source (no offline cache implemented yet) — omit --cached to fetch live",
          },
        ]
      : [];
  }
  if (target.toolName === "grok") {
    return fetchGrokLimitsFromLog(target.identity).then((r) => [{ ...r, provider: providerForTool("grok") }]);
  }
  return [unavailableCached(target)];
}

/** Codex, Kimi, and zai live reads hit a real third-party backend once per
 * identity (Kimi's is one cheap GET to api.kimi.com — see kimi-limits.ts;
 * zai's is one cheap GET to api.z.ai — see zai-limits.ts) — cap concurrency
 * as a courtesy/timeout-safety measure rather than firing every identity at
 * once, even though nothing found in investigation suggests these reads
 * consume visible rate-limit budget themselves. Claude and Grok reads have
 * no such concern (Claude's non-interactive /usage is a single
 * client-intercepted call per identity; Grok spawns a short-lived local ACP
 * process) but are batched through the same pool for simplicity — the cap
 * only meaningfully throttles Codex, Kimi, and zai in practice. Pi and opencode fan out to one
 * backend call per provider they hold a fetchable credential for, so the
 * cap bounds them the same way. */
const MAX_CONCURRENT = 6;

/** `onItemDone`, when given, fires with each item's ORIGINAL index (not the
 * worker loop's own claim order) right as its result lands — this is what
 * lets limits/dispatch.ts's live TTY render update one row in place the
 * moment its fetch resolves, without waiting for every other in-flight
 * fetch too. A fetch may resolve to several rows (pi/opencode fan-out), so
 * the callback receives the whole resolved batch for that target and callers
 * splice it in as a unit. Optional so every other caller (JSON mode,
 * --watch, tests) is unaffected. Exported (unlike the rest of this file's
 * internals) purely so this concurrency/callback mechanism has direct unit
 * coverage without needing real identity files or network access — see
 * test/cli/limits/collect.test.ts. */
export async function runBatched<T, R>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<R>,
  onItemDone?: (index: number, result: R) => unknown,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) {
      const i = next++;
      const result = await fn(items[i]!);
      results[i] = result;
      await onItemDone?.(i, result);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

function fetchTarget(target: LimitTarget, explicitTool: boolean): Promise<ToolLimitResult[]> {
  if (target.toolName === "gemini") return fetchGeminiLimits(target.identity.name === "*" ? undefined : target.identity.name, explicitTool);
  const fetcher = FETCHERS[target.toolName];
  if (!fetcher) {
    return Promise.resolve([
      {
        toolName: target.toolName,
        provider: providerForTool(target.toolName),
        identity: target.identity,
        windows: [],
        status: "unavailable",
        error: `no limits fetcher implemented for "${target.toolName}" yet`,
      },
    ]);
  }
  return fetcher(target.identity, explicitTool);
}

/** Merges every source's answer for the same provider+identity into one row
 * — the limits counterpart of usage/run.ts's aggregateUsageResults. The
 * same upstream account is often reachable through more than one wrapper
 * (a Z.ai key imported into Pi is the same account the zai tool queries), so
 * without this the provider-first report would show duplicate branches.
 * Windows come from the best-ranked live result (the flat targets order
 * puts native tools before pi/opencode, so native wins ties deterministically);
 * statuses rank live > cached > unavailable; error strings and overage info
 * merge like usage's does. Pending rows never share a key with resolved ones
 * (callers replace them wholesale), so they pass through untouched. */
export function aggregateLimitResults(results: ToolLimitResult[]): ToolLimitResult[] {
  const STATUS_RANK = { live: 3, cached: 2, unavailable: 1, pending: 0 } as const;
  const grouped = new Map<string, ToolLimitResult>();
  for (const result of results) {
    const provider = canonicalUsageProvider(result.provider);
    const key = `${provider}\u0000${result.identity.name}`;
    const existing = grouped.get(key);
    if (!existing) {
      grouped.set(key, { ...result, provider });
      continue;
    }
    if (result.status === "pending" || existing.status === "pending") {
      // Keep whichever is still pending only if the other hasn't landed —
      // a resolved result always supersedes a pending placeholder.
      if (existing.status !== "pending" || result.status !== "pending") {
        grouped.set(key, existing.status === "pending" ? { ...result, provider } : existing);
      }
      continue;
    }
    const preferNew = STATUS_RANK[result.status] > STATUS_RANK[existing.status];
    const winner = preferNew ? result : existing;
    const loser = preferNew ? existing : result;
    // A live answer makes any duplicate source's failure irrelevant — its
    // error text must not leak onto a working row. Only when the winner has
    // no windows of its own do the two failure reasons merge, so a
    // multi-source identity shows every reason it couldn't be fetched.
    const errors =
      winner.windows.length === 0
        ? [...new Set([winner.error, loser.error].filter((v): v is string => Boolean(v)))]
        : winner.error
          ? [winner.error]
          : [];
    grouped.set(key, {
      ...winner,
      provider,
      ...(errors.length ? { error: errors.join("; ") } : {}),
      // Same account: a plan label one source read stands for the merged row too.
      ...(winner.plan === undefined && loser.plan !== undefined ? { plan: loser.plan } : {}),
    });
  }
  return [...grouped.values()];
}

/** A swap pool (claude or codex) whose active member is also a target: it shares that
 * member's token and renders as a pointer row, so it is never fetched. */
export function isMirroredPoolTarget(target: LimitTarget, targets: LimitTarget[]): boolean {
  const active = target.identity.swapPool?.active;
  return (
    target.identity.swapPool !== undefined &&
    active !== undefined &&
    targets.some((t) => t !== target && t.toolName === target.toolName && t.identity.name === active)
  );
}

/** Fetches results for an already-collected target list — split out from
 * runLimitsQuery so limits/dispatch.ts's live TTY render can call
 * collectLimitTargets up front (to seed pending placeholder rows before any
 * fetch has even started) and then drive this against the SAME target list,
 * with a per-item callback to update one row in place as it resolves. The
 * callback receives the target's full resolved batch (several rows for the
 * multi-provider clients). */
export async function fetchLimitResults(
  targets: LimitTarget[],
  cached: boolean,
  explicitTool: boolean,
  onItemDone?: (index: number, results: ToolLimitResult[]) => void,
): Promise<ToolLimitResult[]> {
  const batches = await runBatched(
    targets,
    MAX_CONCURRENT,
    async (target): Promise<ToolLimitResult[]> =>
      isMirroredPoolTarget(target, targets)
        ? [
            {
              toolName: target.toolName,
              provider: providerForTool(target.toolName),
              identity: target.identity,
              windows: [],
              status: "unavailable",
              error: `mirrors active member ${target.identity.swapPool!.active} (not fetched)`,
            },
          ]
        : cached
          ? cachedResults(target, explicitTool)
          : fetchTarget(target, explicitTool),
    onItemDone,
  );
  return aggregateLimitResults(batches.flat());
}

export async function runLimitsQuery(
  identityFilter: string | undefined,
  flags: ParsedArgs["flags"],
  cached: boolean,
): Promise<ToolLimitResult[]> {
  const targets = await collectLimitTargets(identityFilter, flags);
  const results = await fetchLimitResults(targets, cached, explicitLimitsTool(flags));
  // Spend-guard notes ride the shared cache (never fetched inline here):
  // breached accounts get the loud over-cap note (qualified by the
  // machine-local mode), degraded ones say why.
  const [cache, config] = await Promise.all([loadSpendGuardCache(), loadSpendGuardConfig()]);
  return annotateWithSpendGuard(results, cache, { mode: config.mode });
}
