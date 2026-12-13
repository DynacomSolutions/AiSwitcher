import { claudeRefsFromPath } from "../cli/sessions/claude-indexer.ts";
import { parseMetaLine } from "../cli/sessions/codex.ts";
import type { Identity } from "../identities/types.ts";
import { contextOfKnown } from "../shared/project-context.ts";
import { validProjectLabel } from "../shared/project-label.ts";
import { absolutePathFromProjectKey, buildKnownProjectIndex, decodeProjectKey, labelFromCwd, type KnownProjectIndex } from "./transcript-project.ts";
import { claudeProjectFolder, classifyTranscript } from "./transcripts/classify.ts";
import { createKimiStepTracker } from "./transcripts/kimi-usage.ts";
import {
  stripTrailingRepoPunctuation,
  TranscriptProjectTracker,
  type TranscriptLineProjects,
} from "./transcripts/shipper.ts";
import type { GatewayProvider, UsageHistoryStored } from "./types.ts";
import { estimateCost, type UsageCounts } from "./usage.ts";
import { codexSessionMetaId, codexSessionMetaProject } from "../cli/sessions/codex.ts";

/**
 * Synthetic gateway app name for pre-gateway historical usage ingested into `gateway_usage`.
 * Live rate and cap queries exclude this app. Console usage and project reports include
 * active imported events once, alongside live events. Never add snapshot totals to them.
 */
export const HISTORICAL_INGEST_APP = "historical-ingest";

/** Tools whose JSONL transcripts in `ais_transcript_file` carry per-turn token usage. */
export const HISTORICAL_TRANSCRIPT_TOOLS = ["claude", "codex", "kimi", "pi", "gemini", "subq"] as const;

/**
 * Providers whose pre-gateway history has no per-turn JSONL token transcripts in `ais_transcript_file`
 * (AWS Cost Explorer, SQLite-backed tools, or Grok chat_history without usage counters).
 * Note: `extractHistoricalHistoryEvents` reconciles ALL canonical gateway providers in
 * `gateway_usage_history` (subtracting already-ingested transcript totals so transcript-backed
 * providers keep their project attribution while filling every pre-gateway gap without double-counting).
 */
export const HISTORY_ONLY_PROVIDERS = new Set<GatewayProvider>(["bedrock", "grok", "opencode", "zai"]);

/**
 * True when an archived transcript identity names a shared pool/swap directory (`swap`, `pool`,
 * or `*-pool`) rather than a single upstream account. Live gateway rows record the served member
 * account, never the pool directory, so pool transcripts use the provider's earliest live gateway
 * timestamp as their cutoff and are deducted from provider-level history residuals.
 */
export function isPoolIdentity(identity: string): boolean {
  const lower = identity.trim().toLowerCase();
  return lower === "swap" || lower === "pool" || lower.endsWith("-pool");
}

export function isSharedTranscriptIdentity(identity: string): boolean {
  const lower = identity.trim().toLowerCase();
  return isPoolIdentity(lower) || lower === "shared" || lower === "default";
}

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
  basalt: "basalt",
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

export interface TranscriptStreamExtractInput {
  tool: string;
  identity: string;
  sessionId: string;
  /** Session archive indexes supply the native reference. */
  nativeSessionRef?: boolean;
  projectKey: string;
  detectedProject?: string | null;
  knownProjects?: Iterable<string>;
  /** The session archive already has the native reference. Remote evidence must match it. */
  requireMatchingSessionMeta?: boolean;
  /** Exclusive upper bound (ms since epoch): events with `ts >= cutoffMs` are skipped. */
  cutoffMs?: number;
  /**
   * Optional per-provider exclusive upper bound (ms since epoch) for multi-provider transcripts
   * such as `pi`. When both `cutoffMs` and `cutoffForProvider(provider)` return a timestamp,
   * the earlier bound applies.
   */
  cutoffForProvider?: (provider: GatewayProvider) => number | undefined;
}

export interface TranscriptExtractInput extends TranscriptStreamExtractInput {
  text: string;
}

export interface HistoricalTranscriptExtractor {
  readonly hasProjectConflict?: boolean;
  pushLine(line: string): void;
  finish(): HistoricalUsageEvent[];
}

function effectiveCutoffMs(input: TranscriptStreamExtractInput, provider: GatewayProvider): number | undefined {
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

const knownIndexes = new WeakMap<object, KnownProjectIndex>();
/** Builds the known-label index once per extractor input, not once per line. */
function knownIndex(input: { knownProjects?: Iterable<string> }): KnownProjectIndex {
  let idx = knownIndexes.get(input);
  if (!idx) {
    idx = buildKnownProjectIndex(input.knownProjects);
    knownIndexes.set(input, idx);
  }
  return idx;
}

/** `learned: false` skips the learned folder lookup, for a caller that has stronger evidence to try first (a git remote). */
function projectFromCwdSafe(cwd: unknown, known?: Iterable<string>, opts: { learned?: boolean } = {}): string | null {
  if (typeof cwd !== "string" || cwd.trim() === "") return null;
  return labelFromCwd(cwd, known, opts) ?? null;
}

function resolveExplicitProject(input: TranscriptStreamExtractInput): string | null {
  if (input.detectedProject) {
    const valid = validProjectLabel(stripTrailingRepoPunctuation(input.detectedProject), contextOfKnown(input.knownProjects));
    if (valid) return valid;
  }
  if (input.projectKey && input.projectKey !== "_") {
    const decoded = decodeProjectKey(input.projectKey, input.knownProjects ?? [], { learned: false });
    if (decoded) return decoded;
  }
  return null;
}

/** Fast check for whether an unparsed JSONL line could possibly contain a repo path or structured project field. */
function lineMayContainProject(line: string): boolean {
  return (
    line.includes("repositories") ||
    line.includes(".worktrees") ||
    line.includes('"cwd"') ||
    line.includes('"project"') ||
    line.includes("Repo:") ||
    line.includes("Repository:") ||
    line.includes("Project:")
  );
}

function pickLineProject(hit: TranscriptLineProjects): string | undefined {
  if (hit.directProject) return hit.directProject;
  if (hit.toolProjects.length === 1) return hit.toolProjects[0];
  if (hit.toolProjects.length > 1) {
    const counts = new Map<string, number>();
    for (const p of hit.toolProjects) counts.set(p, (counts.get(p) ?? 0) + 1);
    let best = hit.toolProjects[hit.toolProjects.length - 1]!;
    let bestCount = 0;
    for (const [p, c] of counts) {
      if (c >= bestCount) {
        bestCount = c;
        best = p;
      }
    }
    return best;
  }
  if (hit.contentProjects.length > 0) {
    const unique = new Set(hit.contentProjects);
    if (unique.size === 1) return hit.contentProjects[0];
  }
  return undefined;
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
  const priced = params.explicitCost !== undefined && params.explicitCost !== null && params.explicitCost >= 0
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

function createClaudeExtractor(
  input: TranscriptStreamExtractInput,
  explicitProject: string | null,
): HistoricalTranscriptExtractor {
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
  const tracker = new TranscriptProjectTracker(knownIndex(input));
  let lastSeenProject: string | null = null;
  let fallbackIdx = 0;

  return {
    pushLine(line: string): void {
      const hasUsage = line.includes('"usage"');
      if (!hasUsage) {
        if (explicitProject === null && lineMayContainProject(line)) {
          const lineProj = pickLineProject(tracker.observeLine(line));
          if (lineProj) lastSeenProject = lineProj;
        }
        return;
      }
      let parsed: Record<string, unknown>;
      try {
        const raw = JSON.parse(line);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
        parsed = raw as Record<string, unknown>;
      } catch {
        return;
      }
      let lineProj: string | null = null;
      if (explicitProject === null) {
        const hit = tracker.observeEntry(parsed);
        const picked = pickLineProject(hit);
        if (picked) {
          lastSeenProject = picked;
          lineProj = picked;
        }
      }
      const msg = parsed.message as Record<string, unknown> | undefined;
      const usage = msg?.usage as Record<string, unknown> | undefined;
      if (!usage || typeof usage !== "object") return;
      const tsMs = parseTimestampMs(parsed.timestamp);
      if (tsMs === undefined) return;

      const messageId = typeof msg?.id === "string" && msg.id.length > 0 ? msg.id : undefined;
      const reqId = typeof parsed.requestId === "string" ? parsed.requestId : "";
      const dedupeKey = messageId !== undefined ? `${messageId}:${reqId}` : undefined;
      const model = typeof msg?.model === "string" && msg.model.trim() !== "" ? msg.model.trim() : null;
      const cwdProj = projectFromCwdSafe(parsed.cwd, knownIndex(input));
      if (cwdProj) lastSeenProject = cwdProj;
      const turnProj = cwdProj ?? explicitProject ?? lineProj ?? lastSeenProject;

      const rec: ClaudeRec = {
        tsMs,
        model,
        inputTokens: nonNegInt(usage.input_tokens),
        outputTokens: nonNegInt(usage.output_tokens),
        cacheReadTokens: nonNegInt(usage.cache_read_input_tokens),
        cacheWriteTokens: nonNegInt(usage.cache_creation_input_tokens),
        project: turnProj,
        keySuffix: dedupeKey ?? `i:${fallbackIdx++}`,
      };

      const seenAt = dedupeKey !== undefined ? byMessage.get(dedupeKey) : undefined;
      if (seenAt !== undefined) {
        rec.project = cwdProj ?? lineProj ?? recs[seenAt]!.project ?? explicitProject ?? lastSeenProject;
        recs[seenAt] = rec;
      } else {
        if (dedupeKey !== undefined) byMessage.set(dedupeKey, recs.length);
        recs.push(rec);
      }
    },
    finish(): HistoricalUsageEvent[] {
      const fallbackProject = explicitProject ?? tracker.resolve({ allowPlurality: true }) ?? lastSeenProject ?? null;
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
          project: r.project ?? fallbackProject,
          historicalKey: `tr:claude:${input.identity}:${input.sessionId}:${r.keySuffix}`,
        });
        if (ev) out.push(ev);
      }
      return out;
    },
  };
}

function createCodexExtractor(
  input: TranscriptStreamExtractInput,
  explicitProject: string | null,
): HistoricalTranscriptExtractor {
  const cutoff = effectiveCutoffMs(input, "codex");
  const out: HistoricalUsageEvent[] = [];
  const tracker = new TranscriptProjectTracker(knownIndex(input));
  let firstRecord = true;
  let model: string | null = null;
  /** The first model name of the file. A turn that came before any model line takes it (an unpriced row cannot be repriced later). */
  let firstModel: string | null = null;
  const modelless: Array<{ index: number; params: Parameters<typeof makeEvent>[0] }> = [];
  const noteModel = (raw: unknown): void => {
    if (typeof raw !== "string" || raw.trim() === "") return;
    model = raw.trim();
    firstModel ??= model;
  };
  let cwdProject: string | null = null;
  let conflictingHeader = false;
  let lastSeenProject: string | null = null;
  let lastTotalSig: string | undefined;
  let idx = 0;
  let sessionId = input.sessionId;

  return {
    get hasProjectConflict() { return conflictingHeader; },
    pushLine(line: string): void {
      if (firstRecord && !input.nativeSessionRef && !input.requireMatchingSessionMeta) {
        sessionId = parseMetaLine(line)?.id || sessionId;
      }
      const relevant = line.includes("token_count") || line.includes("turn_context") || line.includes("session_meta");
      const isHeader = firstRecord;
      firstRecord = false;
      if (!relevant) {
        if (explicitProject === null && lineMayContainProject(line)) {
          const lineProj = pickLineProject(tracker.observeLine(line));
          if (lineProj) lastSeenProject = lineProj;
        }
        return;
      }
      let parsed: Record<string, unknown>;
      try {
        const raw = JSON.parse(line);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
        parsed = raw as Record<string, unknown>;
      } catch {
        return;
      }
      const payload = parsed.payload as Record<string, unknown> | undefined;
      const metaRef = payload && codexSessionMetaId(payload);
      if (parsed.type === "session_meta" && input.nativeSessionRef && typeof metaRef === "string" && metaRef !== input.sessionId) return;
      const projects = explicitProject === null && parsed.type !== "session_meta" ? tracker.observeEntry(parsed) : undefined;
      if (projects) {
        const lineProj = pickLineProject(projects);
        if (lineProj) lastSeenProject = lineProj;
      }
      if (!payload || typeof payload !== "object") return;

      if (parsed.type === "session_meta") {
        if (isHeader && explicitProject === null) {
          const id = codexSessionMetaId(payload);
          const cwd = projectFromCwdSafe(payload.cwd, knownIndex(input), { learned: false });
          if (id !== undefined && id === sessionId) {
            const project = codexSessionMetaProject(payload, cwd);
            conflictingHeader = project === null;
            cwdProject = project === undefined ? projectFromCwdSafe(payload.cwd, knownIndex(input)) : project;
          } else if (!input.requireMatchingSessionMeta && payload.id == null && payload.session_id == null) {
            // Older transcripts without a native id can still provide their working folder.
            cwdProject = cwd;
          }
        }
        if (model === null) noteModel(payload.model);
        return;
      }
      if (parsed.type === "turn_context") {
        const p = projectFromCwdSafe(payload.cwd, knownIndex(input));
        if (p) cwdProject = p;
        // The model of a turn: the plain field, else the collaboration settings of newer Codex versions. A turn with neither keeps the last one.
        const mode = payload.collaboration_mode as { settings?: { model?: unknown } } | undefined;
        noteModel(payload.model ?? mode?.settings?.model);
        return;
      }
      if (parsed.type === "event_msg" && payload.type === "token_count") {
        const info = payload.info as Record<string, unknown> | undefined;
        const usage = info?.last_token_usage as Record<string, unknown> | undefined;
        if (!usage || typeof usage !== "object") return;
        // Codex can emit repeated token_count heartbeats with unchanged total_token_usage.
        const total = info?.total_token_usage as Record<string, unknown> | undefined;
        if (total && typeof total === "object") {
          const sig = `${nonNegInt(total.input_tokens)}:${nonNegInt(total.cached_input_tokens)}:${nonNegInt(total.output_tokens)}`;
          if (sig === lastTotalSig) return;
          lastTotalSig = sig;
        }
        const tsMs = parseTimestampMs(parsed.timestamp);
        if (tsMs === undefined) return;
        const eventIdx = idx++;
        if (cutoff !== undefined && tsMs >= cutoff) return;

        const rawInput = nonNegInt(usage.input_tokens);
        const cached = Math.min(nonNegInt(usage.cached_input_tokens), rawInput);
        const cacheWrite = Math.min(nonNegInt(usage.cache_write_input_tokens), rawInput - cached);
        const uncachedInput = Math.max(0, rawInput - cached - cacheWrite);
        const output = nonNegInt(usage.output_tokens);

        // A `token_count` carries no model of its own (the last turn_context or session_meta names it): the carried-forward name prices the row.
        const ownModel = typeof info?.model === "string" && info.model.trim() !== "" ? info.model.trim() : null;
        const params: Parameters<typeof makeEvent>[0] = {
          tsMs,
          provider: "codex",
          identity: input.identity,
          model: ownModel ?? model,
          inputTokens: uncachedInput,
          outputTokens: output,
          cacheReadTokens: cached,
          cacheWriteTokens: cacheWrite,
          sessionKey: sessionId || null,
          client: "codex",
          project: explicitProject ?? (conflictingHeader ? null : cwdProject ?? lastSeenProject),
          historicalKey: `tr:codex:${input.identity}:${sessionId}:${eventIdx}`,
        };
        const ev = makeEvent(params);
        if (ev) {
          if (params.model === null) modelless.push({ index: out.length, params });
          out.push(ev);
        }
      }
    },
    finish(): HistoricalUsageEvent[] {
      // A turn that came before any model line takes the first model of the file, so no Codex row stays blank and unpriced.
      if (firstModel !== null) {
        for (const { index, params } of modelless) {
          const ev = makeEvent({ ...params, model: firstModel });
          if (ev) out[index] = ev;
        }
      }
      const fallbackProject =
        explicitProject ?? (conflictingHeader ? null : cwdProject ?? tracker.resolve({ allowPlurality: true }) ?? lastSeenProject);
      if (fallbackProject !== null) {
        for (const ev of out) {
          if (ev.project === null) ev.project = fallbackProject;
        }
      }
      return out;
    },
  };
}

function createKimiExtractor(
  input: TranscriptStreamExtractInput,
  explicitProject: string | null,
): HistoricalTranscriptExtractor {
  const stepTracker = createKimiStepTracker();
  const projectTracker = new TranscriptProjectTracker(knownIndex(input));
  let model: string | null = "kimi-for-coding";
  let foundModel = false;

  return {
    pushLine(line: string): void {
      stepTracker.pushLine(line);
      if (explicitProject === null && lineMayContainProject(line)) {
        projectTracker.observeLine(line);
      }
      if (!foundModel && line.includes('"model"')) {
        try {
          const parsed = JSON.parse(line) as Record<string, unknown>;
          const m =
            (typeof parsed.model === "string" && parsed.model) ||
            (typeof (parsed.event as Record<string, unknown> | undefined)?.model === "string" &&
              String((parsed.event as Record<string, unknown>).model));
          if (m && m.trim() !== "") {
            model = m.trim();
            foundModel = true;
          }
        } catch {
          // Ignore malformed JSON line.
        }
      }
    },
    finish(): HistoricalUsageEvent[] {
      const steps = stepTracker.finish();
      if (!steps || steps.length === 0) return [];
      const fileProject = explicitProject ?? projectTracker.resolve({ allowPlurality: true }) ?? null;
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
    },
  };
}

function createPiExtractor(
  input: TranscriptStreamExtractInput,
  explicitProject: string | null,
): HistoricalTranscriptExtractor {
  const out: HistoricalUsageEvent[] = [];
  const seen = new Set<string>();
  const tracker = new TranscriptProjectTracker(knownIndex(input));
  let lastSeenProject: string | null = null;
  let idx = 0;

  return {
    pushLine(line: string): void {
      if (!line.trim()) return;
      let entry: Record<string, unknown>;
      try {
        const raw = JSON.parse(line);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
        entry = raw as Record<string, unknown>;
      } catch {
        return;
      }
      let lineProj: string | null = null;
      if (explicitProject === null) {
        const picked = pickLineProject(tracker.observeEntry(entry));
        if (picked) {
          lastSeenProject = picked;
          lineProj = picked;
        }
      }
      if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") return;
      const msg = entry.message as Record<string, unknown>;
      if (msg.role !== "assistant") return;

      const rawProvider = typeof msg.provider === "string" ? msg.provider.trim().toLowerCase() : "";
      // Skip native CLI adapters whose turns are already recorded in claude/codex transcripts.
      if (rawProvider === "claude-cli" || rawProvider === "codex-cli" || rawProvider === "party-cli") return;
      const provider = canonicalGatewayProvider(rawProvider);
      if (!provider) return;

      const tsMs = parseTimestampMs(entry.timestamp);
      if (tsMs === undefined) return;
      const model = typeof msg.model === "string" && msg.model.trim() !== "" ? msg.model.trim() : null;
      const id = typeof entry.id === "string" ? entry.id : "";
      const dedupeKey = `${id}\u0000${entry.timestamp}\u0000${rawProvider}\u0000${model ?? ""}`;
      if (seen.has(dedupeKey)) return;
      seen.add(dedupeKey);

      const eventIdx = idx++;
      const cutoff = effectiveCutoffMs(input, provider);
      if (cutoff !== undefined && tsMs >= cutoff) return;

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
        project: explicitProject ?? lineProj ?? lastSeenProject,
        historicalKey: `tr:pi:${provider}:${input.identity}:${id || `${input.sessionId}:${eventIdx}`}`,
        explicitCost: recordedCost,
      });
      if (ev) out.push(ev);
    },
    finish(): HistoricalUsageEvent[] {
      const fallbackProject = explicitProject ?? tracker.resolve({ allowPlurality: true }) ?? lastSeenProject ?? null;
      if (fallbackProject !== null) {
        for (const ev of out) {
          if (ev.project === null) ev.project = fallbackProject;
        }
      }
      return out;
    },
  };
}

function createGenericJsonlExtractor(
  provider: GatewayProvider,
  input: TranscriptStreamExtractInput,
  explicitProject: string | null,
): HistoricalTranscriptExtractor {
  const cutoff = effectiveCutoffMs(input, provider);
  const out: HistoricalUsageEvent[] = [];
  const tracker = new TranscriptProjectTracker(knownIndex(input));
  let lastSeenProject: string | null = null;
  let idx = 0;

  return {
    pushLine(line: string): void {
      if (!line.includes("usage")) {
        if (explicitProject === null && lineMayContainProject(line)) {
          const picked = pickLineProject(tracker.observeLine(line));
          if (picked) lastSeenProject = picked;
        }
        return;
      }
      let entry: Record<string, unknown>;
      try {
        const raw = JSON.parse(line);
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
        entry = raw as Record<string, unknown>;
      } catch {
        return;
      }
      let lineProj: string | null = null;
      if (explicitProject === null) {
        const picked = pickLineProject(tracker.observeEntry(entry));
        if (picked) {
          lastSeenProject = picked;
          lineProj = picked;
        }
      }
      const tsMs = parseTimestampMs(entry.timestamp ?? entry.ts ?? entry.time);
      if (tsMs === undefined) return;
      const msg = entry.message && typeof entry.message === "object" ? (entry.message as Record<string, unknown>) : undefined;
      const usageMeta = (entry.usageMetadata ?? msg?.usageMetadata) as Record<string, unknown> | undefined;
      const usage = (entry.usage ?? msg?.usage) as Record<string, unknown> | undefined;
      if (!usageMeta && !usage) return;

      const eventIdx = idx++;
      if (cutoff !== undefined && tsMs >= cutoff) return;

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
      const cwdProj = projectFromCwdSafe(entry.cwd, knownIndex(input));
      if (cwdProj) lastSeenProject = cwdProj;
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
        project: cwdProj ?? explicitProject ?? lineProj ?? lastSeenProject,
        historicalKey: `tr:${provider}:${input.identity}:${input.sessionId}:${eventIdx}`,
      });
      if (ev) out.push(ev);
    },
    finish(): HistoricalUsageEvent[] {
      const fallbackProject = explicitProject ?? tracker.resolve({ allowPlurality: true }) ?? lastSeenProject ?? null;
      if (fallbackProject !== null) {
        for (const ev of out) {
          if (ev.project === null) ev.project = fallbackProject;
        }
      }
      return out;
    },
  };
}

/**
 * Creates a streaming line-by-line extractor for one archived transcript file.
 * Keeps memory bounded regardless of transcript byte size or part count.
 */
export function createHistoricalTranscriptExtractor(
  input: TranscriptStreamExtractInput,
): HistoricalTranscriptExtractor {
  const explicitProject = resolveExplicitProject(input);
  switch (input.tool) {
    case "claude":
      return createClaudeExtractor(input, explicitProject);
    case "codex":
      return createCodexExtractor(input, explicitProject);
    case "kimi":
      return createKimiExtractor(input, explicitProject);
    case "pi":
      return createPiExtractor(input, explicitProject);
    case "gemini":
      return createGenericJsonlExtractor("gemini", input, explicitProject);
    case "subq":
      return createGenericJsonlExtractor("subq", input, explicitProject);
    default:
      return { pushLine: () => {}, finish: () => [] };
  }
}

/**
 * Extracts normalized, vendor-priced, project-attributed historical ledger events from one
 * archived transcript file. Pure function (no DB or filesystem I/O).
 */
export function extractHistoricalTranscriptEvents(input: TranscriptExtractInput): HistoricalUsageEvent[] {
  const extractor = createHistoricalTranscriptExtractor(input);
  for (const line of input.text.split("\n")) {
    extractor.pushLine(line);
  }
  return extractor.finish();
}

export interface HistoricalTranscriptTotal {
  provider: GatewayProvider;
  identity: string;
  day: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estCostUsd: number;
  /**
   * Tokens of the rows in this total that carry a price (`est_cost_usd IS NOT NULL`). Absent means no row is known to be priced, so a host
   * cost is never dropped on the strength of this total. An unpriced transcript row holds real spend that only the host history reports.
   */
  pricedInputTokens?: number;
  pricedOutputTokens?: number;
  pricedCacheReadTokens?: number;
  pricedCacheWriteTokens?: number;
}

/**
 * One day of an unpriced Codex transcript identity (`tr:` rows with a zero or missing cost), summed over
 * `input + output` tokens per project. It is the evidence that attributes a Bedrock host-history day (`hh:bedrock:...`) to projects.
 */
export interface UnpricedProjectDayTotal {
  identity: string;
  /** `YYYY-MM-DD` in the history zone. */
  day: string;
  project: string;
  /** Input plus output tokens of that project on that day. */
  tokens: number;
}

export interface ExtractHistoricalHistoryOptions {
  /** Report each emitted Bedrock model share with incomplete day evidence before the Bedrock split. */
  onUnsupportedBedrockDay?: (identity: string, day: string) => void;
  /** Unpriced Codex transcript days, including the blank share, for splitting Bedrock history. */
  unpricedProjectDays?: readonly UnpricedProjectDayTotal[];
  bedrockIdentities?: readonly BedrockIdentityNames[];
  /** Already-ingested transcript (`tr:...`) totals to deduct so transcripts keep project attribution without double-counting. */
  transcriptTotals?: readonly HistoricalTranscriptTotal[];
  /** Optional per-`(provider\0identity)` live gateway first instant (ms since epoch) for zone-accurate day cutoffs. */
  liveFirstMsByKey?: ReadonlyMap<string, number>;
  /** Optional per-provider pool-member live gateway first instant (ms since epoch) for pool transcript cutoffs. */
  poolLiveFirstMsByProvider?: ReadonlyMap<GatewayProvider, number>;
}

interface UsageTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estCostUsd: number;
  /** Set when a positive source cost was fully covered by live or transcript rows: the cost stays an exact 0. */
  costCovered?: boolean;
}

/** A deduction: the totals to take off, and which part of those tokens comes from rows that carry a price. */
interface DeductTotals extends UsageTotals {
  /** Tokens of the deduction that come from priced rows (`est_cost_usd IS NOT NULL`). Absent means: none are known to be priced. */
  pricedTokens?: UsageTotals;
}

const emptyTotals = (): UsageTotals => ({
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  estCostUsd: 0,
});

function addTotals(dst: UsageTotals, src: UsageTotals): void {
  dst.inputTokens += src.inputTokens;
  dst.outputTokens += src.outputTokens;
  dst.cacheReadTokens += src.cacheReadTokens;
  dst.cacheWriteTokens += src.cacheWriteTokens;
  dst.estCostUsd += src.estCostUsd;
}

function addDeduct(dst: DeductTotals, src: DeductTotals): void {
  addTotals(dst, src);
  if (src.pricedTokens !== undefined) {
    dst.pricedTokens ??= emptyTotals();
    addTotals(dst.pricedTokens, src.pricedTokens);
  }
}

/** The pricing evidence of a deduction: true when every token the items hold is covered by PRICED rows. Cost never drops on unpriced rows. */
function tokensCoveredByPriced(sum: UsageTotals, priced: UsageTotals | undefined): boolean {
  if (priced === undefined) return false;
  const pairs: Array<[number, number]> = [
    [sum.inputTokens, priced.inputTokens],
    [sum.outputTokens, priced.outputTokens],
    [sum.cacheReadTokens, priced.cacheReadTokens],
    [sum.cacheWriteTokens, priced.cacheWriteTokens],
  ];
  return sum.inputTokens + sum.outputTokens + sum.cacheReadTokens + sum.cacheWriteTokens > 0 && pairs.every(([have, covered]) => have <= covered);
}

function dayInZoneSafe(ms: number, zone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: zone || "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

function zoneDayStartMsSafe(day: string, zone: string): number {
  const guess = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(guess)) return Number.NaN;
  try {
    const parts = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone: zone || "UTC",
        hourCycle: "h23",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
      })
        .formatToParts(new Date(guess))
        .map((p) => [p.type, p.value]),
    );
    const localAsUtc = Date.parse(`${parts.year}-${parts.month}-${parts.day}T${parts.hour}:${parts.minute}:${parts.second}Z`);
    return guess - (localAsUtc - guess);
  } catch {
    return guess;
  }
}

function shiftDay(day: string, deltaDays: number): string {
  const ms = Date.parse(`${day}T00:00:00Z`);
  if (!Number.isFinite(ms)) return day;
  return new Date(ms + deltaDays * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Matches `spliceHostRowsWithGateway` / `preCoverageShare` in `src/server/gateway-usage.ts`:
 * returns the share (0..1) of a models-only host history span that falls strictly before `cutoffDay`.
 */
function preCoverageFraction(
  firstDay: string | null,
  lastDay: string | null,
  cutoffDay: string | undefined,
  zone: string,
): number {
  if (!cutoffDay) return 1;
  if (firstDay && firstDay >= cutoffDay) return 0;
  if (firstDay && lastDay && lastDay >= cutoffDay) {
    const firstMs = zoneDayStartMsSafe(firstDay, zone);
    const lastMs = zoneDayStartMsSafe(shiftDay(lastDay, 1), zone) - 1;
    const startMs = zoneDayStartMsSafe(cutoffDay, zone);
    if (!Number.isFinite(firstMs) || !Number.isFinite(lastMs) || !Number.isFinite(startMs)) return 1;
    const raw = lastMs > firstMs ? (startMs - firstMs) / (lastMs - firstMs) : firstMs < startMs ? 1 : 0;
    return Math.min(1, Math.max(0, raw));
  }
  return 1;
}

/** Proportionally deducts `deduct` from `items` in place, clamping every field at 0. */
const COST_COVERED_EPSILON = 1e-6;
/** Float noise left by an equal model deduction (for example 0.1 + 0.2 against 0.3). */
const MODEL_COVERED_RELATIVE_EPSILON = Number.EPSILON * 2;

/**
 * Deducts `deduct` from `items` proportionally per category and returns the part of `deduct` that the
 * items could not absorb (so callers can carry it to another bucket). An item whose positive cost is
 * fully covered keeps an exact cost 0 (`costCovered`) and its remaining tokens; the emitter passes the explicit 0,
 * so the tokens never reprice as phantom extra USD.
 */
function deductProportionally(
  items: UsageTotals[],
  deduct: DeductTotals | undefined,
  modelSpans = false,
  /** Order-independent identity of each item. When set, token counters are conserved on the aggregate (pool deductions). */
  tieKeys?: readonly string[],
): UsageTotals {
  const leftover = emptyTotals();
  if (!deduct) return leftover;
  const sum = emptyTotals();
  for (const item of items) addTotals(sum, item);
  const left = (total: number, sub: number): number => Math.max(0, sub - total);
  leftover.inputTokens = left(sum.inputTokens, deduct.inputTokens);
  leftover.outputTokens = left(sum.outputTokens, deduct.outputTokens);
  leftover.cacheReadTokens = left(sum.cacheReadTokens, deduct.cacheReadTokens);
  leftover.cacheWriteTokens = left(sum.cacheWriteTokens, deduct.cacheWriteTokens);
  leftover.estCostUsd = left(sum.estCostUsd, deduct.estCostUsd);
  if (items.length === 0) return leftover;
  const ratio = (total: number, sub: number): number =>
    total > 0 && sub > 0 ? Math.max(0, 1 - sub / total) : 1;
  const rIn = ratio(sum.inputTokens, deduct.inputTokens);
  const rOut = ratio(sum.outputTokens, deduct.outputTokens);
  const rCr = ratio(sum.cacheReadTokens, deduct.cacheReadTokens);
  const rCw = ratio(sum.cacheWriteTokens, deduct.cacheWriteTokens);
  const rCost = ratio(sum.estCostUsd, deduct.estCostUsd);
  // The tokens of these items are all inside PRICED transcript rows: a cost the transcripts did not absorb is a repeat of their spend, not new spend.
  const coveredByPriced = tokensCoveredByPriced(sum, deduct.pricedTokens);
  // Model spans: round each counter ONCE on the aggregate, then apportion it. Per-item rounding would turn
  // two spans of one token each, halved by a deduction, into two tokens.
  const conserved = modelSpans || tieKeys
    ? ([
        ["inputTokens", rIn],
        ["outputTokens", rOut],
        ["cacheReadTokens", rCr],
        ["cacheWriteTokens", rCw],
      ] as const).map(([c, r]) => distributeByWeights(Math.round(sum[c] * r), items.map((it) => it[c]), 1, tieKeys))
    : null;
  for (const [idx, item] of items.entries()) {
    // Daily rows keep the micro-dollar epsilon. A model cost is explicit at any size: only a deduction that removes the
    // whole total (up to float noise) makes it covered; a real partial residual, however small, stays unrepriced.
    const hadCost = item.estCostUsd > (modelSpans ? 0 : COST_COVERED_EPSILON);
    if (conserved) {
      item.inputTokens = conserved[0]![idx]!;
      item.outputTokens = conserved[1]![idx]!;
      item.cacheReadTokens = conserved[2]![idx]!;
      item.cacheWriteTokens = conserved[3]![idx]!;
    } else {
      item.inputTokens = Math.round(item.inputTokens * rIn);
      item.outputTokens = Math.round(item.outputTokens * rOut);
      item.cacheReadTokens = Math.round(item.cacheReadTokens * rCr);
      item.cacheWriteTokens = Math.round(item.cacheWriteTokens * rCw);
    }
    item.estCostUsd = item.estCostUsd * rCost;
    const fullyDeducted = modelSpans ? rCost <= MODEL_COVERED_RELATIVE_EPSILON : item.estCostUsd <= COST_COVERED_EPSILON;
    if (hadCost && (fullyDeducted || coveredByPriced)) {
      item.estCostUsd = 0;
      item.costCovered = true;
    }
  }
  return leftover;
}

/**
 * Distributes `total` across `weights` using deterministic largest-remainder rounding at `unitScale`
 * precision (1 for integer tokens, 1e6 for USD micro-dollars) so the sum of parts equals `total`.
 * Equal remainders go to the smaller `tieKeys` entry first, so the result does not depend on input order; without keys the index decides.
 */
export function distributeByWeights(total: number, weights: readonly number[], unitScale = 1, tieKeys?: readonly string[]): number[] {
  if (weights.length === 0) return [];
  if (!Number.isFinite(total) || total <= 0) return weights.map(() => 0);
  const weightSum = weights.reduce((s, w) => s + (Number.isFinite(w) && w > 0 ? w : 0), 0);
  if (weightSum <= 0) return weights.map(() => 0);
  const scaledTotal = Math.round(total * unitScale);
  if (scaledTotal <= 0) return weights.map(() => 0);
  const exact = weights.map((w) => (scaledTotal * (Number.isFinite(w) && w > 0 ? w : 0)) / weightSum);
  const floors = exact.map((v) => Math.floor(v));
  const remainder = scaledTotal - floors.reduce((s, v) => s + v, 0);
  if (remainder > 0) {
    const order = exact
      .map((v, i) => ({ i, frac: v - floors[i]! }))
      .sort(
        (a, b) =>
          b.frac - a.frac ||
          (tieKeys ? (tieKeys[a.i]! < tieKeys[b.i]! ? -1 : tieKeys[a.i]! > tieKeys[b.i]! ? 1 : 0) : 0) ||
          a.i - b.i,
      );
    for (let k = 0; k < remainder; k++) {
      floors[order[k % order.length]!.i]! += 1;
    }
  }
  return unitScale === 1 ? floors : floors.map((v) => v / unitScale);
}

/**
 * Apportions dollars by `weights` exactly: each part is its proportional share and the last positive weight takes the
 * remainder, so the parts add up to `total` and a cost under one micro-dollar survives. A span keeps its own cost
 * when the scale is 1; no rounding moves cost between spans or days.
 */
function distributeCostByWeights(total: number, weights: readonly number[]): number[] {
  const clean = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const weightSum = clean.reduce((s, w) => s + w, 0);
  const parts = clean.map(() => 0);
  if (!Number.isFinite(total) || total <= 0 || weightSum <= 0) return parts;
  const last = clean.reduce((l, w, i) => (w > 0 ? i : l), -1);
  let rest = total;
  clean.forEach((w, i) => {
    if (w <= 0) return;
    const part = i === last ? Math.max(0, rest) : (total * w) / weightSum;
    parts[i] = part;
    rest -= part;
  });
  return parts;
}

/**
 * Scales every item by its OWN pre-cutoff fraction (a share of that item's own interval), then conserves each model's
 * aggregate: the integer counters of a model add up to the rounded sum of the exact fractional shares (largest
 * remainder over those shares), and dollars keep the exact scaled sum. A wholly post-cutoff span has fraction 0 and
 * receives nothing.
 */
function scaleModelSpans<T extends UsageTotals & { model: string | null }>(items: readonly T[], fractions: readonly number[]): T[] {
  const byModel = new Map<string, number[]>();
  items.forEach((item, i) => {
    const key = item.model ?? "";
    const list = byModel.get(key);
    if (list) list.push(i);
    else byModel.set(key, [i]);
  });
  const out: T[] = items.map((item) => ({ ...item }));
  const counters = ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const;
  for (const idxs of byModel.values()) {
    if (idxs.length === 1) {
      const i = idxs[0]!;
      const f = fractions[i]!;
      const o = out[i]!;
      for (const c of counters) o[c] = Math.round(items[i]![c] * f);
      o.estCostUsd = items[i]!.estCostUsd * f;
      continue;
    }
    for (const c of counters) {
      const exact = idxs.map((i) => items[i]![c] * fractions[i]!);
      const parts = distributeByWeights(Math.round(exact.reduce((s, v) => s + v, 0)), exact);
      idxs.forEach((i, k) => {
        out[i]![c] = parts[k]!;
      });
    }
    for (const i of idxs) out[i]!.estCostUsd = items[i]!.estCostUsd * fractions[i]!;
  }
  return out;
}

/**
 * Drops duplicate alias rows when two raw provider spellings (for example `zai` and `z-ai`) map to
 * the same canonical provider and carry identical totals for the same `(day, model)`.
 */
function dedupeAliasRows(rows: readonly UsageHistoryStored[], canonicalProvider: GatewayProvider): UsageHistoryStored[] {
  if (rows.length <= 1) return [...rows];
  const ordered = [...rows].sort((a, b) => {
    const aCanon = a.provider.trim().toLowerCase() === canonicalProvider ? 0 : 1;
    const bCanon = b.provider.trim().toLowerCase() === canonicalProvider ? 0 : 1;
    return aCanon - bCanon || a.provider.localeCompare(b.provider);
  });
  const seen = new Map<string, string>();
  const out: UsageHistoryStored[] = [];
  for (const r of ordered) {
    const rawProv = r.provider.trim().toLowerCase();
    const sig = [
      r.day ?? "",
      r.model ?? "",
      // Disjoint spans of one model are distinct evidence even when their totals match: the interval is part of the signature.
      r.firstDay ?? "",
      r.lastDay ?? "",
      nonNegInt(r.inputTokens),
      nonNegInt(r.outputTokens),
      nonNegInt(r.cacheReadTokens),
      nonNegInt(r.cacheWriteTokens),
      Number.isFinite(r.estCostUsd) && r.estCostUsd > 0 ? String(r.estCostUsd) : "0",
    ].join("\u0000");
    const prevProv = seen.get(sig);
    if (prevProv !== undefined && prevProv !== rawProv) continue;
    if (prevProv === undefined) seen.set(sig, rawProv);
    out.push(r);
  }
  return out;
}

/**
 * Converts `gateway_usage_history` rows for ALL canonical gateway providers into idempotent
 * `HistoricalUsageEvent` rows strictly before each `(provider, identity)`'s first live gateway day
 * (`liveFirstDayByKey`, keyed by `provider\0identity` -> `YYYY-MM-DD`).
 *
 * Uses `host-snapshot-daily` when available for a `(provider, identity)`, and falls back to
 * `host-snapshot-models` only when no daily cost rows exist for that `(provider, identity)`, so
 * the two sources are never added together. When `host-snapshot-daily-tokens` holds daily token
 * weights for a models-only `(provider, identity)`, each model's residual is distributed across
 * those real daily dates by token share using deterministic largest-remainder rounding instead of
 * collapsing onto one anchor day.
 *
 * When `opts.transcriptTotals` is supplied, already-ingested transcript (`tr:...`) totals are
 * subtracted per `(provider, identity, day)` (and for models-only identities, across pre-cutoff days),
 * plus provider-level pool/shared transcript totals (`swap`, `pool`, `*-pool`, `shared`, `default`)
 * proportionally across that provider's history identities on the same day. This preserves 100% of
 * transcript project attribution while ensuring zero dropped dollars and zero double-counting.
 */
export function extractHistoricalHistoryEvents(
  rows: readonly UsageHistoryStored[],
  liveFirstDayByKey: ReadonlyMap<string, string>,
  opts: ExtractHistoricalHistoryOptions = {},
): HistoricalUsageEvent[] {
  const byKey = new Map<
    string,
    { zone: string; daily: UsageHistoryStored[]; dailyTokens: UsageHistoryStored[]; models: UsageHistoryStored[] }
  >();
  const provZone = new Map<GatewayProvider, string>();
  for (const r of rows) {
    const provider = canonicalGatewayProvider(r.provider);
    if (!provider) continue;
    if (!provZone.has(provider)) provZone.set(provider, r.zone || "UTC");
    const key = `${provider}\u0000${r.identity}`;
    let bucket = byKey.get(key);
    if (!bucket) {
      bucket = { zone: r.zone || "UTC", daily: [], dailyTokens: [], models: [] };
      byKey.set(key, bucket);
    }
    if (r.source === "host-snapshot-daily" && r.day) bucket.daily.push(r);
    else if (r.source === "host-snapshot-daily-tokens" && r.day) bucket.dailyTokens.push(r);
    else if (r.source === "host-snapshot-models") bucket.models.push(r);
  }

  const cutoffFor = (key: string, zone: string): string | undefined => {
    const ms = opts.liveFirstMsByKey?.get(key);
    if (ms !== undefined && Number.isFinite(ms)) return dayInZoneSafe(ms, zone);
    return liveFirstDayByKey.get(key);
  };

  const providerCutoffDay = (provider: GatewayProvider): string | undefined => {
    const poolMs = opts.poolLiveFirstMsByProvider?.get(provider);
    if (poolMs !== undefined && Number.isFinite(poolMs)) {
      return dayInZoneSafe(poolMs, provZone.get(provider) ?? "UTC");
    }
    const prefix = `${provider}\u0000`;
    if (opts.liveFirstMsByKey) {
      let minMs: number | undefined;
      for (const [k, ms] of opts.liveFirstMsByKey) {
        if (!k.startsWith(prefix) || !Number.isFinite(ms)) continue;
        if (minMs === undefined || ms < minMs) minMs = ms;
      }
      if (minMs !== undefined) return dayInZoneSafe(minMs, provZone.get(provider) ?? "UTC");
    }
    let minDay: string | undefined;
    for (const [k, day] of liveFirstDayByKey) {
      if (!k.startsWith(prefix)) continue;
      if (minDay === undefined || day < minDay) minDay = day;
    }
    return minDay;
  };

  // Index already-ingested transcript (`tr:...`) totals.
  const trByIdDay = new Map<string, DeductTotals>();
  const trByIdPreCutoff = new Map<string, DeductTotals>();
  const poolTrByProvDay = new Map<string, DeductTotals>();
  for (const t of opts.transcriptTotals ?? []) {
    const idKey = `${t.provider}\u0000${t.identity}`;
    const totals: DeductTotals = {
      inputTokens: nonNegInt(t.inputTokens),
      outputTokens: nonNegInt(t.outputTokens),
      cacheReadTokens: nonNegInt(t.cacheReadTokens),
      cacheWriteTokens: nonNegInt(t.cacheWriteTokens),
      estCostUsd: Number.isFinite(t.estCostUsd) && t.estCostUsd > 0 ? t.estCostUsd : 0,
      pricedTokens: {
        inputTokens: nonNegInt(t.pricedInputTokens),
        outputTokens: nonNegInt(t.pricedOutputTokens),
        cacheReadTokens: nonNegInt(t.pricedCacheReadTokens),
        cacheWriteTokens: nonNegInt(t.pricedCacheWriteTokens),
        estCostUsd: 0,
      },
    };
    const idDayKey = `${idKey}\u0000${t.day}`;
    const existingDay = trByIdDay.get(idDayKey) ?? emptyTotals();
    addDeduct(existingDay, totals);
    trByIdDay.set(idDayKey, existingDay);

    const bucket = byKey.get(idKey);
    const idCutoff = bucket ? cutoffFor(idKey, bucket.zone) : liveFirstDayByKey.get(idKey);
    if (idCutoff === undefined || t.day < idCutoff) {
      const existingAll: DeductTotals = trByIdPreCutoff.get(idKey) ?? emptyTotals();
      addDeduct(existingAll, totals);
      trByIdPreCutoff.set(idKey, existingAll);
    }

    if (isSharedTranscriptIdentity(t.identity) && !byKey.has(idKey)) {
      const provDayKey = `${t.provider}\u0000${t.day}`;
      const existingPool: DeductTotals = poolTrByProvDay.get(provDayKey) ?? emptyTotals();
      addDeduct(existingPool, totals);
      poolTrByProvDay.set(provDayKey, existingPool);
    }
  }

  interface PendingDaily extends UsageTotals {
    provider: GatewayProvider;
    identity: string;
    day: string;
    model: string | null;
  }

  interface PendingModelEvent extends UsageTotals {
    provider: GatewayProvider;
    identity: string;
    model: string | null;
    effectiveDay: string;
    /** Kept span of an unspread item; a pool leftover on a day inside it may deduct from the item. */
    firstDay?: string | null;
    lastDay?: string | null;
    /** True when `effectiveDay` lies outside every stored span of the model: the date is a fallback, not evidence. */
    unsupportedDay?: boolean;
  }

  const dailyByProvDay = new Map<string, PendingDaily[]>();
  const modelsByProv = new Map<GatewayProvider, PendingModelEvent[]>();
  const out: HistoricalUsageEvent[] = [];

  for (const [key, bucket] of byKey) {
    const [provider, identity] = key.split("\u0000") as [GatewayProvider, string];
    const cutoffDay = cutoffFor(key, bucket.zone);

    const dailyRows = dedupeAliasRows(bucket.daily, provider);
    const modelRows = dedupeAliasRows(bucket.models, provider);
    const dailyTokenRows = dedupeAliasRows(bucket.dailyTokens, provider);

    const dailyHasCost = dailyRows.some((r) => Number.isFinite(r.estCostUsd) && r.estCostUsd > 0);
    const modelsHasCost = modelRows.some((r) => Number.isFinite(r.estCostUsd) && r.estCostUsd > 0);
    if (dailyRows.length > 0 && (dailyHasCost || !modelsHasCost)) {
      // Aggregate daily rows by (day, model) in case provider aliases map to the same canonical provider.
      const aggByDay = new Map<string, Map<string, PendingDaily>>();
      for (const r of dailyRows) {
        if (!r.day) continue;
        if (cutoffDay !== undefined && r.day >= cutoffDay) continue;
        let byModel = aggByDay.get(r.day);
        if (!byModel) {
          byModel = new Map();
          aggByDay.set(r.day, byModel);
        }
        const mKey = r.model ?? "";
        let item = byModel.get(mKey);
        if (!item) {
          item = { provider, identity, day: r.day, model: r.model, ...emptyTotals() };
          byModel.set(mKey, item);
        }
        addTotals(item, {
          inputTokens: nonNegInt(r.inputTokens),
          outputTokens: nonNegInt(r.outputTokens),
          cacheReadTokens: nonNegInt(r.cacheReadTokens),
          cacheWriteTokens: nonNegInt(r.cacheWriteTokens),
          estCostUsd: Number.isFinite(r.estCostUsd) && r.estCostUsd > 0 ? r.estCostUsd : 0,
        });
      }

      for (const [day, byModel] of aggByDay) {
        const items = [...byModel.values()];
        deductProportionally(items, trByIdDay.get(`${key}\u0000${day}`));
        const provDayKey = `${provider}\u0000${day}`;
        const list = dailyByProvDay.get(provDayKey) ?? [];
        list.push(...items);
        dailyByProvDay.set(provDayKey, list);
      }
      continue;
    }

    if (modelRows.length === 0) continue;

    // Aggregate models rows by model and compute overall span matching `historyHostRows` in gateway-usage.ts.
    interface PendingModel extends UsageTotals {
      model: string | null;
      firstDay: string | null;
      lastDay: string | null;
    }
    // Apply the cutoff to each stored interval before combining amounts for the same day.
    // Even adjacent intervals can have different costs on opposite sides of the cutoff.
    const modelItems: PendingModel[] = [];
    let groupFirst: string | null = null;
    let groupLast: string | null = null;
    const spanOrder = [...modelRows].sort(
      (a, b) =>
        (a.model ?? "").localeCompare(b.model ?? "") ||
        (a.firstDay ?? "").localeCompare(b.firstDay ?? "") ||
        (a.lastDay ?? "").localeCompare(b.lastDay ?? ""),
    );
    for (const r of spanOrder) {
      if (r.firstDay && (groupFirst === null || r.firstDay < groupFirst)) groupFirst = r.firstDay;
      if (r.lastDay && (groupLast === null || r.lastDay > groupLast)) groupLast = r.lastDay;
      const rFirst = r.firstDay || null;
      const rLast = r.lastDay || null;
      const item = { model: r.model, firstDay: rFirst, lastDay: rLast, ...emptyTotals() };
      modelItems.push(item);
      addTotals(item, {
        inputTokens: nonNegInt(r.inputTokens),
        outputTokens: nonNegInt(r.outputTokens),
        cacheReadTokens: nonNegInt(r.cacheReadTokens),
        cacheWriteTokens: nonNegInt(r.cacheWriteTokens),
        estCostUsd: Number.isFinite(r.estCostUsd) && r.estCostUsd > 0 ? r.estCostUsd : 0,
      });
    }

    // Collect daily token weights from `host-snapshot-daily-tokens` when available.
    const allTokenWeightByDay = new Map<string, number>();
    const preTokenWeightByDay = new Map<string, number>();
    for (const r of dailyTokenRows) {
      if (!r.day) continue;
      const w =
        nonNegInt(r.inputTokens) +
        nonNegInt(r.outputTokens) +
        nonNegInt(r.cacheReadTokens) +
        nonNegInt(r.cacheWriteTokens);
      if (w <= 0) continue;
      allTokenWeightByDay.set(r.day, (allTokenWeightByDay.get(r.day) ?? 0) + w);
      if (cutoffDay === undefined || r.day < cutoffDay) {
        preTokenWeightByDay.set(r.day, (preTokenWeightByDay.get(r.day) ?? 0) + w);
      }
    }

    // The cutoff applies per supported model interval: weights outside an item's own span never count for it. A span
    // with weighted days inside it keeps the pre-cutoff share of THOSE days (a wholly post-cutoff span keeps nothing, and no
    // pre-cutoff anchor is guessed for it); a span without any weighted day falls back to its own date share.
    const inSpan = (item: { firstDay: string | null; lastDay: string | null }, day: string): boolean =>
      (item.firstDay === null || day >= item.firstDay) && (item.lastDay === null || day <= item.lastDay);
    const itemFractions = modelItems.map((item) => {
      let all = 0;
      let pre = 0;
      for (const [day, w] of allTokenWeightByDay) if (inSpan(item, day)) all += w;
      for (const [day, w] of preTokenWeightByDay) if (inSpan(item, day)) pre += w;
      return all > 0
        ? Math.min(1, Math.max(0, pre / all))
        : preCoverageFraction(item.firstDay, item.lastDay, cutoffDay, bucket.zone);
    });
    if (itemFractions.every((f) => f <= 0)) continue;

    const scaledItems = scaleModelSpans(modelItems, itemFractions);

    deductProportionally(scaledItems, trByIdPreCutoff.get(key), true);

    const sortedPreTokenDays = [...preTokenWeightByDay.entries()].sort((a, b) => a[0].localeCompare(b[0]));
    const provModels = modelsByProv.get(provider) ?? [];
    for (const [itemIndex, item] of scaledItems.entries()) {
      if (itemFractions[itemIndex]! <= 0) continue;
      // No weighted day inside the span: never borrow a day outside it. The item takes the anchor path below,
      // which keeps all spend on one model date that the publication guard reports as unverified.
      const dayEntries = sortedPreTokenDays.filter(
        ([day]) =>
          (item.firstDay === null || day >= item.firstDay) &&
          (item.lastDay === null || day <= item.lastDay),
      );
      if (dayEntries.length > 0) {
        const weights = dayEntries.map(([, w]) => w);
        const inParts = distributeByWeights(item.inputTokens, weights, 1);
        const outParts = distributeByWeights(item.outputTokens, weights, 1);
        const crParts = distributeByWeights(item.cacheReadTokens, weights, 1);
        const cwParts = distributeByWeights(item.cacheWriteTokens, weights, 1);
        const costParts = distributeCostByWeights(item.estCostUsd, weights);
        for (let i = 0; i < dayEntries.length; i++) {
          const day = dayEntries[i]![0];
          const inputTokens = inParts[i]!;
          const outputTokens = outParts[i]!;
          const cacheReadTokens = crParts[i]!;
          const cacheWriteTokens = cwParts[i]!;
          const estCostUsd = costParts[i]!;
          if (estCostUsd <= 0 && inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens <= 0) {
            continue;
          }
          provModels.push({
            provider,
            identity,
            model: item.model,
            effectiveDay: day,
            ...(item.firstDay === null || item.lastDay === null ? { unsupportedDay: true } : {}),
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            estCostUsd,
            // A fully covered cost keeps an exact 0: the emitter never reprices the remaining tokens.
            ...(item.costCovered ? { costCovered: true } : {}),
          });
        }
        continue;
      }

      const anchorDay = item.lastDay ?? item.firstDay ?? groupLast ?? groupFirst ?? "2026-11-01";
      const effectiveDay = cutoffDay !== undefined && anchorDay >= cutoffDay ? shiftDay(cutoffDay, -1) : anchorDay;
      provModels.push({
        provider,
        identity,
        model: item.model,
        effectiveDay,
        firstDay: item.firstDay,
        lastDay: item.lastDay,
        // No weighted day lies inside the span, so the anchor date is a guess even when it falls within the span.
        unsupportedDay: true,
        inputTokens: item.inputTokens,
        outputTokens: item.outputTokens,
        cacheReadTokens: item.cacheReadTokens,
        cacheWriteTokens: item.cacheWriteTokens,
        estCostUsd: item.estCostUsd,
        ...(item.costCovered ? { costCovered: true } : {}),
      });
    }
    modelsByProv.set(provider, provModels);
  }

  // Deduct pool-identity transcript totals (`swap`, `pool`, `*-pool`) proportionally per (provider, day).
  const poolLeftoverByProvDay = new Map<string, UsageTotals>();
  for (const [provDayKey, items] of dailyByProvDay) {
    // Pool tokens are conserved on the aggregate. An indivisible token goes by a fixed key (identity, model, day), never by input order.
    const leftover = deductProportionally(
      items,
      poolTrByProvDay.get(provDayKey),
      false,
      items.map((it) => `${it.identity}\u0000${it.model ?? ""}\u0000${it.day}`),
    );
    const leftSum =
      leftover.inputTokens + leftover.outputTokens + leftover.cacheReadTokens + leftover.cacheWriteTokens + leftover.estCostUsd;
    if (leftSum > 0) {
      const provider = provDayKey.slice(0, provDayKey.indexOf("\u0000")) as GatewayProvider;
      const day = provDayKey.slice(provDayKey.indexOf("\u0000") + 1);
      const provCutoff = providerCutoffDay(provider);
      if (provCutoff === undefined || day < provCutoff) {
        const acc = poolLeftoverByProvDay.get(provDayKey) ?? emptyTotals();
        addTotals(acc, leftover);
        poolLeftoverByProvDay.set(provDayKey, acc);
      }
    }
    for (const item of items) {
      if (item.estCostUsd <= 1e-6 && item.inputTokens + item.outputTokens + item.cacheReadTokens + item.cacheWriteTokens <= 0) {
        continue;
      }
      const tsMs = Date.parse(`${item.day}T12:00:00Z`);
      if (!Number.isFinite(tsMs)) continue;
      const ev = makeEvent({
        tsMs,
        provider: item.provider,
        identity: item.identity,
        model: item.model,
        inputTokens: nonNegInt(item.inputTokens),
        outputTokens: nonNegInt(item.outputTokens),
        cacheReadTokens: nonNegInt(item.cacheReadTokens),
        cacheWriteTokens: nonNegInt(item.cacheWriteTokens),
        sessionKey: null,
        client: "host-history",
        project: null,
        historicalKey: `hh:daily:${item.provider}:${item.identity}:${item.day}:${item.model ?? ""}`,
        explicitCost: item.estCostUsd > 1e-6 ? item.estCostUsd : item.costCovered ? 0 : null,
      });
      if (ev) out.push(ev);
    }
  }

  // Deduct remaining pre-cutoff pool-identity transcript totals across `host-snapshot-models` items
  // when a provider has no daily rows on those days, so pool transcripts never double-count `hh:models:`.
  // Strictly per (provider, day): a leftover only deducts from `hh:models:` items that cover that day.
  const poolForModelsByProvDay = new Map<string, DeductTotals>();
  for (const [provDayKey, leftover] of poolLeftoverByProvDay) {
    const existing: DeductTotals = poolForModelsByProvDay.get(provDayKey) ?? emptyTotals();
    addTotals(existing, leftover);
    poolForModelsByProvDay.set(provDayKey, existing);
  }
  for (const [provDayKey, totals] of poolTrByProvDay) {
    if (dailyByProvDay.has(provDayKey)) continue;
    const sep = provDayKey.indexOf("\u0000");
    const provider = provDayKey.slice(0, sep) as GatewayProvider;
    const day = provDayKey.slice(sep + 1);
    const provCutoff = providerCutoffDay(provider);
    if (provCutoff !== undefined && day >= provCutoff) continue;
    const existing: DeductTotals = poolForModelsByProvDay.get(provDayKey) ?? emptyTotals();
    addDeduct(existing, totals);
    poolForModelsByProvDay.set(provDayKey, existing);
  }

  for (const [provDayKey, deduct] of [...poolForModelsByProvDay].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))) {
    const sep = provDayKey.indexOf("\u0000");
    const provider = provDayKey.slice(0, sep) as GatewayProvider;
    const day = provDayKey.slice(sep + 1);
    const covering = (modelsByProv.get(provider) ?? []).filter(
      (item) =>
        item.effectiveDay === day ||
        (item.firstDay != null && item.lastDay != null && item.firstDay <= day && day <= item.lastDay),
    );
    if (covering.length > 0) {
      deductProportionally(
        covering,
        deduct,
        true,
        covering.map((it) => [it.identity, it.model ?? "", it.effectiveDay, it.firstDay ?? "", it.lastDay ?? ""].join("\u0000")),
      );
    }
  }

  // Price each part before combining days. Keep unknown prices separate so a missing price
  // cannot erase a stored cost or make unpriced usage appear fully priced.
  const unsupportedAccountDays = new Set<string>();
  interface MergedModelEvent extends PendingModelEvent {
    explicit: number | null;
  }
  const itemCost = (item: PendingModelEvent): number | null => {
    if (item.estCostUsd > 0) return item.estCostUsd;
    if (item.costCovered) return 0;
    return estimateCost(item.provider, {
      ...(item.model ? { model: item.model } : {}),
      inputTokens: nonNegInt(item.inputTokens),
      outputTokens: nonNegInt(item.outputTokens),
      cacheReadTokens: nonNegInt(item.cacheReadTokens),
      cacheWriteTokens: nonNegInt(item.cacheWriteTokens),
    }) ?? null;
  };
  const priced = new Map<string, MergedModelEvent>();
  const unpriced = new Map<string, MergedModelEvent>();
  for (const items of modelsByProv.values()) {
    for (const item of items) {
      if (item.estCostUsd <= 0 && item.inputTokens + item.outputTokens + item.cacheReadTokens + item.cacheWriteTokens <= 0) continue;
      const key = `hh:models:${item.provider}:${item.identity}:${item.effectiveDay}:${item.model ?? ""}`;
      const explicit = itemCost(item);
      const group = explicit === null ? unpriced : priced;
      const prior = group.get(key);
      if (!prior) group.set(key, { ...item, explicit });
      else {
        addTotals(prior, item);
        if (prior.explicit !== null && explicit !== null) prior.explicit += explicit;
        prior.unsupportedDay ||= item.unsupportedDay;
      }
    }
  }
  for (const group of [priced, unpriced]) for (const [key, item] of group) {
    const mixed = group === unpriced && priced.has(key);
    const historicalKey = mixed ? `${key}:unpriced` : key;
    if (mixed && (priced.has(historicalKey) || unpriced.has(historicalKey))) {
      throw new Error("Ambiguous historical model key for an unpriced share");
    }
    const tsMs = Date.parse(`${item.effectiveDay}T12:00:00Z`);
    if (!Number.isFinite(tsMs)) continue;
    const ev = makeEvent({
      tsMs,
      provider: item.provider,
      identity: item.identity,
      model: item.model,
      inputTokens: nonNegInt(item.inputTokens),
      outputTokens: nonNegInt(item.outputTokens),
      cacheReadTokens: nonNegInt(item.cacheReadTokens),
      cacheWriteTokens: nonNegInt(item.cacheWriteTokens),
      sessionKey: null,
      client: "host-history",
      project: null,
      historicalKey,
      explicitCost: item.explicit,
    });
    if (ev) {
      out.push(ev);
      if (item.unsupportedDay) {
        unsupportedAccountDays.add(`${item.provider}\u0000${item.identity}\u0000${item.effectiveDay}`);
        if (item.provider === "bedrock") opts.onUnsupportedBedrockDay?.(item.identity, item.effectiveDay);
      }
    }
  }

  return splitBedrockHistoryByProject(out, opts.unpricedProjectDays ?? [], opts.bedrockIdentities, unsupportedAccountDays);
}

/** Largest relative gap between the Bedrock day and the Codex evidence day (`input + output` tokens) that still counts as the same traffic. */
export const BEDROCK_SPLIT_TOKEN_TOLERANCE = 0.05;

export type BedrockIdentityNames = Pick<Identity, "name" | "aliases">;

/** Maps names and aliases to one registry entry. Conflicting claims cannot prove an alias. */
function bedrockIdentityOwners(registry: readonly BedrockIdentityNames[]): Map<string, string | null> {
  const owners = new Map<string, string | null>();
  for (const { name, aliases } of registry) {
    for (const label of [name, ...(aliases ?? [])]) {
      const prior = owners.get(label);
      owners.set(label, prior === undefined || prior === name ? name : null);
    }
  }
  return owners;
}

/** Preserve the blank share when comparing an entire account day. */
export function indexBedrockProjectDays(evidence: readonly UnpricedProjectDayTotal[]) {
  // day -> identity -> project -> tokens
  const byDay = new Map<string, Map<string, Map<string, number>>>();
  for (const row of evidence) {
    const project = validProjectLabel(row.project) ?? "";
    const tokens = nonNegInt(row.tokens);
    if (tokens <= 0) continue;
    const days = byDay.get(row.day) ?? new Map<string, Map<string, number>>();
    const projects = days.get(row.identity) ?? new Map<string, number>();
    projects.set(project, (projects.get(project) ?? 0) + tokens);
    days.set(row.identity, projects);
    byDay.set(row.day, days);
  }
  return byDay;
}

/** The paused preview and the publisher must apply the same token test. */
export function bedrockDayRejection(dayTokens: number, projects: ReadonlyMap<string, number> | undefined) {
  if (dayTokens <= 0) return "noHostTokens";
  if (!projects || projects.size === 0) return "noCodexTokens";
  if (projects.size === 1 && projects.has("")) return "noProject";
  let candidateTokens = 0;
  for (const tokens of projects.values()) candidateTokens += tokens;
  if (Math.abs(candidateTokens - dayTokens) / Math.max(candidateTokens, dayTokens) > BEDROCK_SPLIT_TOKEN_TOLERANCE) return "tokenMismatch";
  return null;
}

/**
 * Exact identity evidence has priority. A registered alias can match only when one history identity and one
 * evidence identity remain for that account and day. A token match alone cannot prove an identity.
 */
export function splitBedrockHistoryByProject(
  events: HistoricalUsageEvent[],
  evidence: readonly UnpricedProjectDayTotal[],
  registry: readonly BedrockIdentityNames[] = [],
  /** `provider\0identity\0day` account days that carry a fallback model date. Project evidence of such a day is never applied. */
  unsupportedAccountDays: ReadonlySet<string> = new Set(),
): HistoricalUsageEvent[] {
  if (evidence.length === 0) return events;
  const byDay = indexBedrockProjectDays(evidence);
  if (byDay.size === 0) return events;

  const groups = new Map<string, HistoricalUsageEvent[]>();
  for (const e of events) {
    if (e.provider !== "bedrock" || !e.historicalKey.startsWith("hh:")) continue;
    const gk = `${e.identity}\u0000${e.ts.slice(0, 10)}`;
    const list = groups.get(gk) ?? [];
    list.push(e);
    groups.set(gk, list);
  }
  const owners = bedrockIdentityOwners(registry);
  const accountDayKey = (owner: string, day: string): string => `${owner}\u0000${day}`;
  const historyAccounts = new Map<string, number>();
  for (const key of groups.keys()) {
    const [identity = "", day = ""] = key.split("\u0000");
    const owner = owners.get(identity);
    if (owner == null) continue;
    const accountKey = accountDayKey(owner, day);
    historyAccounts.set(accountKey, (historyAccounts.get(accountKey) ?? 0) + 1);
  }
  const replacements = new Map<HistoricalUsageEvent, HistoricalUsageEvent[]>();
  for (const [gk, group] of groups) {
    const [identity = "", day = ""] = gk.split("\u0000");
    if (unsupportedAccountDays.has(`bedrock\u0000${gk}`)) continue;
    if (group.some((event) => event.project !== null) || !group.some((event) => (event.estCostUsd ?? 0) > 0)) continue;
    const dayTokens = group.reduce((sum, e) => sum + e.inputTokens + e.outputTokens, 0);
    if (dayTokens <= 0) continue;

    const evidenceForDay = byDay.get(day);
    if (!evidenceForDay) continue;
    let projects = evidenceForDay.get(identity);
    const owner = owners.get(identity);
    if (!projects && owner != null && historyAccounts.get(accountDayKey(owner, day)) === 1) {
      const aliases = [...evidenceForDay].filter(([candidate]) => owners.get(candidate) === owner);
      if (aliases.length === 1) projects = aliases[0]![1];
    }
    if (!projects || bedrockDayRejection(dayTokens, projects)) continue;

    const shares = [...projects].sort((a, b) => a[0].localeCompare(b[0]));
    const weights = shares.map(([, tokens]) => tokens);
    for (const e of group) {
      const parts = {
        input: distributeByWeights(e.inputTokens, weights),
        output: distributeByWeights(e.outputTokens, weights),
        cacheRead: distributeByWeights(e.cacheReadTokens, weights),
        cacheWrite: distributeByWeights(e.cacheWriteTokens, weights),
        cost: e.estCostUsd === null ? null : distributeCostByWeights(e.estCostUsd, weights),
      };
      const slices: HistoricalUsageEvent[] = [];
      shares.forEach(([project], i) => {
        const slice: HistoricalUsageEvent = {
          ...e,
          project: project || null,
          inputTokens: parts.input[i]!,
          outputTokens: parts.output[i]!,
          cacheReadTokens: parts.cacheRead[i]!,
          cacheWriteTokens: parts.cacheWrite[i]!,
          estCostUsd: parts.cost === null ? null : parts.cost[i]!,
          historicalKey: project ? `${e.historicalKey}:p:${project}` : e.historicalKey,
        };
        const empty = slice.inputTokens + slice.outputTokens + slice.cacheReadTokens + slice.cacheWriteTokens <= 0 && (slice.estCostUsd ?? 0) <= 0;
        if (!empty) slices.push(slice);
      });
      if (slices.length > 0) replacements.set(e, slices);
    }
  }
  if (replacements.size === 0) return events;
  return events.flatMap((e) => replacements.get(e) ?? [e]);
}

/** The `ais_session_file` columns that name where a session lives. `identity` is NULL in production: nothing writes it. */
export interface SessionFilePlace {
  kind: string;
  identity?: string | null;
  root?: string | null;
  relPath?: string | null;
  pool?: string | null;
}

const SESSION_ROOT_SUBFOLDERS = new Set(["projects", "sessions", "archived_sessions"]);

const splitPath = (value: string | null | undefined): string[] => (value ?? "").replace(/\\/g, "/").split("/").filter((s) => s !== "");

const cleanIdentitySegment = (raw: string | undefined): string | null => {
  if (raw === undefined) return null;
  // Same rule as `classifyTranscript`: `<identity>.projects` is the identity folder with projects kept beside it.
  const id = (raw.endsWith(".projects") && raw.length > ".projects".length ? raw.slice(0, -".projects".length) : raw).trim();
  return id === "" || id.startsWith(".") ? null : id;
};

function sessionRootParts(rootPath: SessionFilePlace["root"]): string[] {
  const root = splitPath(rootPath);
  while (root.length > 0 && SESSION_ROOT_SUBFOLDERS.has(root[root.length - 1]!)) root.pop();
  return root;
}

function structuredSessionIdentity(kind: string, relPath: SessionFilePlace["relPath"], root: string[]): string | null {
  const rel = splitPath(relPath);
  if (rel.length >= 3 && rel[0] === kind) {
    const id = cleanIdentitySegment(rel[1]);
    if (id) return id;
  }
  const at = root.lastIndexOf(kind);
  if (at >= 0 && at < root.length - 1) {
    const id = cleanIdentitySegment(root[at + 1]);
    if (id) return id;
  }
  const base = root[root.length - 1];
  for (const prefix of [`.${kind}-`, `${kind}-`]) {
    if (base?.startsWith(prefix) && base.length > prefix.length) return base.slice(prefix.length);
  }
  return null;
}

/** Identity from the tool's explicit path layouts. A generic storage root gives no proof. */
export function deriveSessionPathIdentity(place: Pick<SessionFilePlace, "kind" | "root" | "relPath">): string | null {
  return structuredSessionIdentity(place.kind, place.relPath, sessionRootParts(place.root));
}

/**
 * The identity an archived session belongs to, spelled exactly as `classifyTranscript` spells it for `ais_transcript_file`,
 * so the `tr:<tool>:<identity>:<session>:...` ledger keys of both archives are the same and a session counts once.
 * Order: the stored column; the explicit path layouts; the swap pool folder; `default` for a bare `.<tool>` root;
 * any other plain folder name. Returns null only when nothing names an identity (the file is then retried, never dropped).
 */
export function deriveSessionIdentity(place: SessionFilePlace, checkpoint?: string | null): string | null {
  const direct = place.identity?.trim();
  if (direct) return direct;
  const kind = place.kind;
  const root = sessionRootParts(place.root);
  const structured = structuredSessionIdentity(kind, place.relPath, root);
  if (structured !== null) return structured;
  const base = root[root.length - 1];
  const pool = place.pool?.trim();
  if (pool) return pool;
  if (kind === "claude") {
    const split = splitClaudeRef(place.root, place.relPath);
    // Keep the original account key on replay. A different account cannot supply folder evidence.
    if (split) return checkpoint?.trim() || split.identity;
  }
  if (base === `.${kind}` || base === kind) return "default";
  if (base && !base.startsWith(".")) return base;
  return null;
}

// A session archive can split the shipper path immediately after the tool directory.
// Only join a literal tool root and a complete relative account layout. Never re-key an imported event.
function splitClaudeRef(root?: string | null, relative?: string | null) {
  if (!root || !relative || !/(?:^|[\\/])claude[\\/]*$/u.test(root)) return undefined;
  const path = relative.replaceAll("\\", "/");
  if (path.startsWith("claude/") || path.startsWith("projects/")) return undefined;
  return classifyTranscript("claude/" + path);
}

/**
 * Authoritative registry mapping of normalised absolute native Claude config directories to account names.
 * The registry owns `configDir` per entry and a folder name is NOT guaranteed to equal the account name, so a path alone
 * never proves ownership. The caller builds this from live registry entries, drops retired entries, and omits any
 * directory claimed by more than one account.
 */
export type ClaudeConfigDirRegistry = ReadonlyMap<string, string>;

/** Keep the native directory boundary even when the archive starts inside a project. */
export function nativeClaudeRoot(root: string | null | undefined) {
  const path = root?.replaceAll("\\", "/").replace(/\/+$/, "");
  if (!path || !/(?:^|\/)\.claude\/identities\//u.test(path)) return undefined;
  const match = path.match(/^(\/(?:[^/]+\/)*\.claude\/identities\/[^/]+)(?:\/(?:sessions|archived_sessions|projects(?:\/([^/]+))?))?$/u);
  const key = match?.[2];
  if (!match || /[\x00-\x1f\x7f]/.test(path) || path.split("/").some(part => part === "." || part === "..")
    || (key && !/^-[a-z0-9._-]+$/iu.test(key) && !absolutePathFromProjectKey(key))) return { dir: null, key: null };
  return { dir: match[1]!, key };
}

/** The registry proves ownership only for an exact native config directory. */
export function registryClaudeIdentity(root: string | null | undefined, registry: ClaudeConfigDirRegistry | undefined): string | null {
  if (!registry) return null;
  const dir = nativeClaudeRoot(root)?.dir;
  return dir ? registry.get(dir) ?? null : null;
}

/** Independent account claims for Claude archive files and copies. Storage basenames cannot prove ownership. */
export function claudeSessionAccounts(place: SessionFilePlace, registry?: ClaudeConfigDirRegistry): string[] {
  const defaultRoot = /(?:^|[\\\/])\.claude(?:[\\\/](?:projects|sessions|archived_sessions))*[\\\/]*$/;
  return [
    place.identity?.trim(),
    splitClaudeRef(place.root, place.relPath)?.identity,
    place.pool?.trim(),
    defaultRoot.test(place.root ?? "") ? "default" : null,
    deriveSessionPathIdentity({ kind: place.kind, root: null, relPath: place.relPath }),
    deriveSessionPathIdentity({ kind: place.kind, root: place.root, relPath: null }),
    registryClaudeIdentity(place.root, registry),
  ].filter((account): account is string => Boolean(account));
}

/** Require every explicit Claude account claim to agree. */
export function sessionFileMatchesIdentity(place: SessionFilePlace, identity: string, registry?: ClaudeConfigDirRegistry): boolean {
  if (place.kind !== "claude") return deriveSessionIdentity(place) === identity;
  const identities = claudeSessionAccounts(place, registry);
  return identities.length > 0 && identities.every((account) => account === identity);
}

/** The Claude project folder key of a session path (`projects/<key>/...`), else `_` like `NO_PROJECT`. */
export function deriveSessionProjectKey(kind: string, relPath: string | null | undefined, root?: string | null, previewNested = false): string {
  if (kind !== "claude" || !relPath || /[\x00-\x1f\x7f]/.test(relPath)) return "_";
  // Some archive roots include the encoded folder. Only accept the complete
  // shipper layout and a session tail, never a repository name from the root.
  const archive = root?.replaceAll("\\", "/").replace(/\/+$/, "");
  const tail = relPath.replaceAll("\\", "/");
  const native = nativeClaudeRoot(root);
  if (native && !native.dir) return "_";
  if (native?.key) {
    if (!/^(?:[^/]+|[^/]+\/subagents\/agent-[^/]+)\.jsonl$/u.test(tail)) return "_";
    return claudeProjectFolder([native.key, ...tail.split("/")]) ?? "_";
  }
  const layout = archive?.match(/(?:^|\/)(claude\/(?:[^/]+\.projects|[^/]+\/projects)\/[^/]+)$/u)?.[1];
  // Once the root supplies the folder, never reinterpret a rejected tail as a new project.
  if (layout) {
    if (!previewNested && !/^(?:[^/]+|[^/]+\/subagents\/agent-[^/]+)\.jsonl$/u.test(tail)) return "_";
    const ref = classifyTranscript(layout + "/" + tail);
    return ref && (/^-[a-z0-9._-]+$/iu.test(ref.projectKey) || absolutePathFromProjectKey(ref.projectKey)) ? ref.projectKey : "_";
  }
  const split = splitClaudeRef(root, relPath);
  if (split) return split.projectKey;
  const rel = relPath.replace(/\\/g, "/").split("/");
  const first = rel[0]!;
  if (first === "claude") return classifyTranscript(rel.join("/"))?.projectKey ?? "_";
  if (first === "projects") return claudeProjectFolder(rel.slice(1)) ?? "_";
  // A path relative to the projects directory starts at the encoded project folder.
  if (/^-[a-z0-9._-]+$/iu.test(first) || absolutePathFromProjectKey(first)) return claudeProjectFolder(rel) ?? "_";
  return "_";
}

/** Only the project folder of the exact archived Claude session can supply path evidence. */
export function verifiedSessionFolder(place: SessionFilePlace, identity: string, session: string, previewNested = false, registry?: ClaudeConfigDirRegistry): string {
  if (place.kind !== "claude" || !place.relPath || !sessionFileMatchesIdentity(place, identity, registry)) return "_";
  const path = place.relPath.replaceAll("\\", "/");
  const native = nativeClaudeRoot(place.root);
  if (native) {
    // Check the same complete path even when the archive stores the folder in the relative path.
    if (!native.dir || registry?.get(native.dir) !== identity) return "_";
    const suffix = place.root!.replaceAll("\\", "/").replace(/\/+$/, "").slice(native.dir.length);
    const parts = (suffix + "/" + path).match(/^\/projects\/([^/]+)\/(.+)$/u);
    if (!parts || claudeRefsFromPath(parts[2]!).sessionRef !== session) return "_";
    return deriveSessionProjectKey(place.kind, parts[2], native.dir + "/projects/" + parts[1]);
  }
  // The account itself can be named "subagents". The shipper parses only the tail after the project key.
  const ref = path.startsWith("claude/") ? classifyTranscript(path) : splitClaudeRef(place.root, path);
  if ((ref?.sessionId ?? claudeRefsFromPath(path).sessionRef) !== session) return "_";
  return deriveSessionProjectKey(place.kind, path, place.root, previewNested);
}
