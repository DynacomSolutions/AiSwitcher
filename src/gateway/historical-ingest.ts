import { projectFromCwd } from "../cli/sessions/indexer-shared.ts";
import { validProjectLabel } from "../shared/project-label.ts";
import { decodeProjectKey } from "./transcript-project.ts";
import { kimiSteps } from "./transcripts/kimi-usage.ts";
import { detectProjectFromTranscriptBytes } from "./transcripts/shipper.ts";
import type { GatewayProvider, UsageHistoryStored } from "./types.ts";
import { estimateCost, type UsageCounts } from "./usage.ts";

/**
 * Synthetic gateway app name for pre-gateway historical usage ingested into `gateway_usage`.
 * Live gateway endpoints (`usageByModel`, `usageByModelDaily`, `usageByIdentity`, `usageByApp`,
 * `tokensToday`, `usageBySession`, and `tools-rollup-pg.ts`) exclude this app so `/api/usage`
 * never double-counts against `gateway_usage_history` and daily app caps stay untouched.
 * `projects-rollup-pg.ts` includes it so `/api/usage/projects` reflects the full all-time
 * usage history with real project, repo, and org attribution.
 */
export const HISTORICAL_INGEST_APP = "historical-ingest";

/** Tools whose JSONL transcripts in `ais_transcript_file` carry per-turn token usage. */
export const HISTORICAL_TRANSCRIPT_TOOLS = ["claude", "codex", "kimi", "pi", "gemini", "subq"] as const;

/**
 * Providers whose pre-gateway history has no per-turn JSONL token transcripts in `ais_transcript_file`
 * (AWS Cost Explorer, SQLite-backed tools, or Grok chat_history without usage counters).
 * These are reconciled from `gateway_usage_history` strictly before each `(provider, identity)`'s
 * first live gateway day.
 */
export const HISTORY_ONLY_PROVIDERS = new Set<GatewayProvider>(["bedrock", "grok", "opencode", "zai"]);

const PROVIDER_MAP: Record<string, GatewayProvider> = {
  claude: "claude",
  anthropic: "claude",
  codex: "codex",
  openai: "codex",
  grok: "grok",
  xai: "grok",
  kimi: "kimi",
  moonshot: "kimi",
  zai: "zai",
  "z-ai": "zai",
  "z.ai": "zai",
  opencode: "opencode",
  "opencode-go": "opencode",
  gemini: "gemini",
  google: "gemini",
  subq: "subq",
  bedrock: "bedrock",
  "aws-bedrock": "bedrock",
  grokbuild: "grokbuild",
  localllm: "localllm",
};

/** Maps a tool or canonical usage provider name to its gateway provider, or undefined. */
export function canonicalGatewayProvider(raw: string): GatewayProvider | undefined {
  return PROVIDER_MAP[raw.trim().toLowerCase()];
}

export interface HistoricalUsageEvent {
  ts: string;
  provider: GatewayProvider;
  identity: string;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estCostUsd: number | null;
  sessionKey: string | null;
  client: string;
  project: string | null;
  historicalKey: string;
}

export interface TranscriptExtractInput {
  tool: string;
  identity: string;
  sessionId: string;
  projectKey: string;
  detectedProject?: string | null;
  text: string;
  knownProjects?: Iterable<string>;
  /** Exclusive upper bound (ms since epoch): events with `ts >= cutoffMs` are skipped. */
  cutoffMs?: number;
  /**
   * Optional per-provider exclusive upper bound (ms since epoch) for multi-provider transcripts
   * such as `pi`. When both `cutoffMs` and `cutoffForProvider(provider)` return a timestamp,
   * the earlier bound applies.
   */
  cutoffForProvider?: (provider: GatewayProvider) => number | undefined;
}

function effectiveCutoffMs(input: TranscriptExtractInput, provider: GatewayProvider): number | undefined {
  const perProvider = input.cutoffForProvider?.(provider);
  if (input.cutoffMs !== undefined && perProvider !== undefined) {
    return Math.min(input.cutoffMs, perProvider);
  }
  return perProvider ?? input.cutoffMs;
}

const nonNegInt = (v: unknown): number =>
  typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.trunc(v) : 0;

function parseTimestampMs(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1_000_000_000_000 ? raw : raw > 1_000_000_000 ? raw * 1000 : undefined;
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return undefined;
}

function projectFromCwdSafe(cwd: unknown): string | null {
  if (typeof cwd !== "string" || cwd.trim() === "") return null;
  return validProjectLabel(projectFromCwd(cwd)) ?? null;
}

function resolveFileProject(input: TranscriptExtractInput): string | null {
  if (input.detectedProject) {
    const valid = validProjectLabel(input.detectedProject);
    if (valid) return valid;
  }
  const fromBytes = detectProjectFromTranscriptBytes(input.tool, new TextEncoder().encode(input.text));
  if (fromBytes) {
    const valid = validProjectLabel(fromBytes);
    if (valid) return valid;
  }
  if (input.projectKey && input.projectKey !== "_") {
    const decoded = decodeProjectKey(input.projectKey, input.knownProjects ?? []);
    if (decoded) return decoded;
  }
  return null;
}

function makeEvent(params: {
  tsMs: number;
  provider: GatewayProvider;
  identity: string;
  model: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  sessionKey: string | null;
  client: string;
  project: string | null;
  historicalKey: string;
  explicitCost?: number | null;
}): HistoricalUsageEvent | undefined {
  const total = params.inputTokens + params.outputTokens + params.cacheReadTokens + params.cacheWriteTokens;
  if (total <= 0 && (params.explicitCost === undefined || params.explicitCost === null || params.explicitCost <= 0)) {
    return undefined;
  }
  const counts: UsageCounts = {
    ...(params.model ? { model: params.model } : {}),
    inputTokens: params.inputTokens,
    outputTokens: params.outputTokens,
    cacheReadTokens: params.cacheReadTokens,
    cacheWriteTokens: params.cacheWriteTokens,
  };
  const priced = params.explicitCost !== undefined && params.explicitCost !== null && params.explicitCost > 0
    ? params.explicitCost
    : estimateCost(params.provider, counts) ?? null;
  return {
    ts: new Date(params.tsMs).toISOString(),
    provider: params.provider,
    identity: params.identity,
    model: params.model,
    inputTokens: params.inputTokens,
    outputTokens: params.outputTokens,
    cacheReadTokens: params.cacheReadTokens,
    cacheWriteTokens: params.cacheWriteTokens,
    estCostUsd: priced,
    sessionKey: params.sessionKey,
    client: params.client,
    project: params.project,
    historicalKey: params.historicalKey,
  };
}

function extractClaude(input: TranscriptExtractInput, fileProject: string | null): HistoricalUsageEvent[] {
  interface ClaudeRec {
    tsMs: number;
    model: string | null;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    project: string | null;
    keySuffix: string;
  }
  const recs: ClaudeRec[] = [];
  const byMessage = new Map<string, number>();
  let fallbackIdx = 0;

  for (const line of input.text.split("\n")) {
    if (!line.includes('"usage"')) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const msg = parsed.message as Record<string, unknown> | undefined;
    const usage = msg?.usage as Record<string, unknown> | undefined;
    if (!usage || typeof usage !== "object") continue;
    const tsMs = parseTimestampMs(parsed.timestamp);
    if (tsMs === undefined) continue;

    const messageId = typeof msg?.id === "string" && msg.id.length > 0 ? msg.id : undefined;
    const reqId = typeof parsed.requestId === "string" ? parsed.requestId : "";
    const dedupeKey = messageId !== undefined ? `${messageId}:${reqId}` : undefined;
    const model = typeof msg?.model === "string" && msg.model.trim() !== "" ? msg.model.trim() : null;
    const cwdProj = projectFromCwdSafe(parsed.cwd);

    const rec: ClaudeRec = {
      tsMs,
      model,
      inputTokens: nonNegInt(usage.input_tokens),
      outputTokens: nonNegInt(usage.output_tokens),
      cacheReadTokens: nonNegInt(usage.cache_read_input_tokens),
      cacheWriteTokens: nonNegInt(usage.cache_creation_input_tokens),
      project: cwdProj ?? fileProject,
      keySuffix: dedupeKey ?? `i:${fallbackIdx++}`,
    };

    const seenAt = dedupeKey !== undefined ? byMessage.get(dedupeKey) : undefined;
    if (seenAt !== undefined) {
      rec.project = cwdProj ?? recs[seenAt]!.project ?? fileProject;
      recs[seenAt] = rec;
    } else {
      if (dedupeKey !== undefined) byMessage.set(dedupeKey, recs.length);
      recs.push(rec);
    }
  }

  const cutoff = effectiveCutoffMs(input, "claude");
  const out: HistoricalUsageEvent[] = [];
  for (const r of recs) {
    if (cutoff !== undefined && r.tsMs >= cutoff) continue;
    const ev = makeEvent({
      tsMs: r.tsMs,
      provider: "claude",
      identity: input.identity,
      model: r.model,
      inputTokens: r.inputTokens,
      outputTokens: r.outputTokens,
      cacheReadTokens: r.cacheReadTokens,
      cacheWriteTokens: r.cacheWriteTokens,
      sessionKey: input.sessionId || null,
      client: "claude",
      project: r.project,
      historicalKey: `tr:claude:${input.identity}:${input.sessionId}:${r.keySuffix}`,
    });
    if (ev) out.push(ev);
  }
  return out;
}

function extractCodex(input: TranscriptExtractInput, fileProject: string | null): HistoricalUsageEvent[] {
  const cutoff = effectiveCutoffMs(input, "codex");
  const out: HistoricalUsageEvent[] = [];
  let model: string | null = null;
  let currentProject: string | null = fileProject;
  let lastTotalSig: string | undefined;
  let idx = 0;

  for (const line of input.text.split("\n")) {
    if (!line.includes("token_count") && !line.includes("turn_context") && !line.includes("session_meta")) continue;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const payload = parsed.payload as Record<string, unknown> | undefined;
    if (!payload || typeof payload !== "object") continue;

    if (parsed.type === "session_meta") {
      const p = projectFromCwdSafe(payload.cwd);
      if (p) currentProject = p;
      continue;
    }
    if (parsed.type === "turn_context") {
      const p = projectFromCwdSafe(payload.cwd);
      if (p) currentProject = p;
      if (typeof payload.model === "string" && payload.model.trim() !== "") model = payload.model.trim();
      continue;
    }
    if (parsed.type === "event_msg" && payload.type === "token_count") {
      const info = payload.info as Record<string, unknown> | undefined;
      const usage = info?.last_token_usage as Record<string, unknown> | undefined;
      if (!usage || typeof usage !== "object") continue;
      // Codex can emit repeated token_count heartbeats with unchanged total_token_usage.
      const total = info?.total_token_usage as Record<string, unknown> | undefined;
      if (total && typeof total === "object") {
        const sig = `${nonNegInt(total.input_tokens)}:${nonNegInt(total.cached_input_tokens)}:${nonNegInt(total.output_tokens)}`;
        if (sig === lastTotalSig) continue;
        lastTotalSig = sig;
      }
      const tsMs = parseTimestampMs(parsed.timestamp);
      if (tsMs === undefined) continue;
      const eventIdx = idx++;
      if (cutoff !== undefined && tsMs >= cutoff) continue;

      const rawInput = nonNegInt(usage.input_tokens);
      const cached = Math.min(nonNegInt(usage.cached_input_tokens), rawInput);
      const cacheWrite = Math.min(nonNegInt(usage.cache_write_input_tokens), rawInput - cached);
      const uncachedInput = Math.max(0, rawInput - cached - cacheWrite);
      const output = nonNegInt(usage.output_tokens);

      const ev = makeEvent({
        tsMs,
        provider: "codex",
        identity: input.identity,
        model,
        inputTokens: uncachedInput,
        outputTokens: output,
        cacheReadTokens: cached,
        cacheWriteTokens: cacheWrite,
        sessionKey: input.sessionId || null,
        client: "codex",
        project: currentProject,
        historicalKey: `tr:codex:${input.identity}:${input.sessionId}:${eventIdx}`,
      });
      if (ev) out.push(ev);
    }
  }
  return out;
}

function extractKimi(input: TranscriptExtractInput, fileProject: string | null): HistoricalUsageEvent[] {
  const lines = input.text.split("\n");
  const steps = kimiSteps(lines);
  if (!steps || steps.length === 0) return [];

  let model: string | null = "kimi-for-coding";
  for (const line of lines) {
    if (!line.includes('"model"')) continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      const m =
        (typeof parsed.model === "string" && parsed.model) ||
        (typeof (parsed.event as Record<string, unknown> | undefined)?.model === "string" &&
          String((parsed.event as Record<string, unknown>).model));
      if (m && m.trim() !== "") {
        model = m.trim();
        break;
      }
    } catch {
      continue;
    }
  }

  const cutoff = effectiveCutoffMs(input, "kimi");
  const out: HistoricalUsageEvent[] = [];
  for (const step of steps) {
    if (!step.counts || !Number.isFinite(step.end)) continue;
    if (cutoff !== undefined && step.end >= cutoff) continue;
    const ev = makeEvent({
      tsMs: step.end,
      provider: "kimi",
      identity: input.identity,
      model,
      inputTokens: step.counts.inputTokens,
      outputTokens: step.counts.outputTokens,
      cacheReadTokens: step.counts.cacheReadTokens,
      cacheWriteTokens: step.counts.cacheWriteTokens,
      sessionKey: input.sessionId || null,
      client: "kimi",
      project: fileProject,
      historicalKey: `tr:kimi:${input.identity}:${input.sessionId}:${step.start}:${step.end}`,
    });
    if (ev) out.push(ev);
  }
  return out;
}

function extractPi(input: TranscriptExtractInput, fileProject: string | null): HistoricalUsageEvent[] {
  const out: HistoricalUsageEvent[] = [];
  const seen = new Set<string>();
  let idx = 0;

  for (const line of input.text.split("\n")) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
    const msg = entry.message as Record<string, unknown>;
    if (msg.role !== "assistant") continue;

    const rawProvider = typeof msg.provider === "string" ? msg.provider.trim().toLowerCase() : "";
    // Skip native CLI adapters whose turns are already recorded in claude/codex transcripts.
    if (rawProvider === "claude-cli" || rawProvider === "codex-cli" || rawProvider === "party-cli") continue;
    const provider = canonicalGatewayProvider(rawProvider);
    if (!provider) continue;

    const tsMs = parseTimestampMs(entry.timestamp);
    if (tsMs === undefined) continue;
    const model = typeof msg.model === "string" && msg.model.trim() !== "" ? msg.model.trim() : null;
    const id = typeof entry.id === "string" ? entry.id : "";
    const dedupeKey = `${id}\u0000${entry.timestamp}\u0000${rawProvider}\u0000${model ?? ""}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const eventIdx = idx++;
    const cutoff = effectiveCutoffMs(input, provider);
    if (cutoff !== undefined && tsMs >= cutoff) continue;

    const usage = msg.usage && typeof msg.usage === "object" ? (msg.usage as Record<string, unknown>) : {};
    const costObj = usage.cost && typeof usage.cost === "object" ? (usage.cost as Record<string, unknown>) : {};
    const recordedCost = typeof costObj.total === "number" && Number.isFinite(costObj.total) && costObj.total > 0 ? costObj.total : null;

    const ev = makeEvent({
      tsMs,
      provider,
      identity: input.identity,
      model,
      inputTokens: nonNegInt(usage.input),
      outputTokens: nonNegInt(usage.output),
      cacheReadTokens: nonNegInt(usage.cacheRead),
      cacheWriteTokens: nonNegInt(usage.cacheWrite),
      sessionKey: input.sessionId || null,
      client: "pi",
      project: fileProject,
      historicalKey: `tr:pi:${provider}:${input.identity}:${id || `${input.sessionId}:${eventIdx}`}`,
      explicitCost: recordedCost,
    });
    if (ev) out.push(ev);
  }
  return out;
}

function extractGenericJsonl(
  provider: GatewayProvider,
  input: TranscriptExtractInput,
  fileProject: string | null,
): HistoricalUsageEvent[] {
  const cutoff = effectiveCutoffMs(input, provider);
  const out: HistoricalUsageEvent[] = [];
  let idx = 0;

  for (const line of input.text.split("\n")) {
    if (!line.includes("usage")) continue;
    let entry: Record<string, unknown>;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    const tsMs = parseTimestampMs(entry.timestamp ?? entry.ts ?? entry.time);
    if (tsMs === undefined) continue;
    const msg = entry.message && typeof entry.message === "object" ? (entry.message as Record<string, unknown>) : undefined;
    const usageMeta = (entry.usageMetadata ?? msg?.usageMetadata) as Record<string, unknown> | undefined;
    const usage = (entry.usage ?? msg?.usage) as Record<string, unknown> | undefined;
    if (!usageMeta && !usage) continue;

    const eventIdx = idx++;
    const cutoff = effectiveCutoffMs(input, provider);
    if (cutoff !== undefined && tsMs >= cutoff) continue;

    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    if (usageMeta && typeof usageMeta === "object") {
      const prompt = nonNegInt(usageMeta.promptTokenCount);
      cacheReadTokens = Math.min(nonNegInt(usageMeta.cachedContentTokenCount), prompt);
      inputTokens = Math.max(0, prompt - cacheReadTokens);
      outputTokens = nonNegInt(usageMeta.candidatesTokenCount) + nonNegInt(usageMeta.thoughtsTokenCount);
    } else if (usage && typeof usage === "object") {
      inputTokens = nonNegInt(usage.input_tokens ?? usage.prompt_tokens);
      outputTokens = nonNegInt(usage.output_tokens ?? usage.completion_tokens);
      cacheReadTokens = nonNegInt(usage.cache_read_input_tokens ?? usage.cached_tokens);
      cacheWriteTokens = nonNegInt(usage.cache_creation_input_tokens);
    }

    const model =
      (typeof entry.model === "string" && entry.model.trim()) ||
      (typeof msg?.model === "string" && msg.model.trim()) ||
      null;
    const cwdProj = projectFromCwdSafe(entry.cwd);
    const ev = makeEvent({
      tsMs,
      provider,
      identity: input.identity,
      model,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      sessionKey: input.sessionId || null,
      client: input.tool,
      project: cwdProj ?? fileProject,
      historicalKey: `tr:${provider}:${input.identity}:${input.sessionId}:${eventIdx}`,
    });
    if (ev) out.push(ev);
  }
  return out;
}

/**
 * Extracts normalized, vendor-priced, project-attributed historical ledger events from one
 * archived transcript file. Pure function (no DB or filesystem I/O).
 */
export function extractHistoricalTranscriptEvents(input: TranscriptExtractInput): HistoricalUsageEvent[] {
  const fileProject = resolveFileProject(input);
  switch (input.tool) {
    case "claude":
      return extractClaude(input, fileProject);
    case "codex":
      return extractCodex(input, fileProject);
    case "kimi":
      return extractKimi(input, fileProject);
    case "pi":
      return extractPi(input, fileProject);
    case "gemini":
      return extractGenericJsonl("gemini", input, fileProject);
    case "subq":
      return extractGenericJsonl("subq", input, fileProject);
    default:
      return [];
  }
}

/**
 * Converts `gateway_usage_history` rows for non-transcript providers (`bedrock`, `grok`, `opencode`, `zai`)
 * into idempotent `HistoricalUsageEvent` rows strictly before each `(provider, identity)`'s first live
 * gateway day (`liveFirstDayByKey`, keyed by `provider\0identity` -> `YYYY-MM-DD`).
 *
 * Uses `host-snapshot-daily` when available for a `(provider, identity)`, and falls back to
 * `host-snapshot-models` only when no daily cost rows exist for that `(provider, identity)`,
 * so the two sources are never added together.
 */
export function extractHistoricalHistoryEvents(
  rows: readonly UsageHistoryStored[],
  liveFirstDayByKey: ReadonlyMap<string, string>,
): HistoricalUsageEvent[] {
  const byKey = new Map<string, { daily: UsageHistoryStored[]; models: UsageHistoryStored[] }>();
  for (const r of rows) {
    const provider = canonicalGatewayProvider(r.provider);
    if (!provider || !HISTORY_ONLY_PROVIDERS.has(provider)) continue;
    const key = `${provider}\u0000${r.identity}`;
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = { daily: [], models: [] };
      byKey.set(key, bucket);
    }
    if (r.source === "host-snapshot-daily" && r.day) bucket.daily.push(r);
    else if (r.source === "host-snapshot-models") bucket.models.push(r);
  }

  const out: HistoricalUsageEvent[] = [];
  for (const [key, bucket] of byKey) {
    const [provider, identity] = key.split("\u0000") as [GatewayProvider, string];
    const cutoffDay = liveFirstDayByKey.get(key);

    if (bucket.daily.length > 0) {
      for (const r of bucket.daily) {
        if (!r.day) continue;
        if (cutoffDay !== undefined && r.day >= cutoffDay) continue;
        const tsMs = Date.parse(`${r.day}T12:00:00Z`);
        if (!Number.isFinite(tsMs)) continue;
        const ev = makeEvent({
          tsMs,
          provider,
          identity,
          model: r.model,
          inputTokens: nonNegInt(r.inputTokens),
          outputTokens: nonNegInt(r.outputTokens),
          cacheReadTokens: nonNegInt(r.cacheReadTokens),
          cacheWriteTokens: nonNegInt(r.cacheWriteTokens),
          sessionKey: null,
          client: "host-history",
          project: null,
          historicalKey: `hh:daily:${provider}:${identity}:${r.day}:${r.model ?? ""}`,
          explicitCost: r.estCostUsd > 0 ? r.estCostUsd : null,
        });
        if (ev) out.push(ev);
      }
      continue;
    }

    for (const r of bucket.models) {
      const anchorDay = r.lastDay ?? r.firstDay ?? "2026-11-01";
      // If the model row spans into live gateway coverage, clamp the anchor day to the day before live coverage.
      const effectiveDay =
        cutoffDay !== undefined && anchorDay >= cutoffDay
          ? new Date(Date.parse(`${cutoffDay}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10)
          : anchorDay;
      // If the row started on or after live coverage, skip it completely.
      if (cutoffDay !== undefined && r.firstDay && r.firstDay >= cutoffDay) continue;
      const tsMs = Date.parse(`${effectiveDay}T12:00:00Z`);
      if (!Number.isFinite(tsMs)) continue;
      const ev = makeEvent({
        tsMs,
        provider,
        identity,
        model: r.model,
        inputTokens: nonNegInt(r.inputTokens),
        outputTokens: nonNegInt(r.outputTokens),
        cacheReadTokens: nonNegInt(r.cacheReadTokens),
        cacheWriteTokens: nonNegInt(r.cacheWriteTokens),
        sessionKey: null,
        client: "host-history",
        project: null,
        historicalKey: `hh:models:${provider}:${identity}:${effectiveDay}:${r.model ?? ""}`,
        explicitCost: r.estCostUsd > 0 ? r.estCostUsd : null,
      });
      if (ev) out.push(ev);
    }
  }
  return out;
}
