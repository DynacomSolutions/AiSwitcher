import type { UsageCounts } from "../usage.ts";

export interface KimiStep {
  start: number;
  end: number;
  counts?: UsageCounts;
  /** The step ended with an error, abort, cancel or interrupt. Set only when true. */
  failed?: true;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function count(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** Kimi Code writes normalized usage on each step end. Cache hits are separate from inputOther. */
function stepCounts(value: unknown): UsageCounts | undefined {
  const usage = object(value);
  if (!usage) return undefined;
  const { inputOther, output, inputCacheRead, inputCacheCreation } = usage;
  if (!count(inputOther) || !count(output) || !count(inputCacheCreation)) return undefined;
  if (inputCacheRead !== undefined && !count(inputCacheRead)) return undefined;
  if (inputOther + output + (inputCacheRead ?? 0) + inputCacheCreation === 0) return undefined;
  return { inputTokens: inputOther, outputTokens: output, cacheReadTokens: inputCacheRead ?? 0, cacheWriteTokens: inputCacheCreation };
}

/** Returns only timestamps and counters. An incomplete or failed step still blocks an ambiguous time match. */
export function kimiSteps(lines: Iterable<string>): KimiStep[] | undefined {
  const open = new Map<string, number>();
  const result: KimiStep[] = [];
  for (const line of lines) {
    if (!line.includes('"step.begin"') && !line.includes('"step.end"')) continue;
    let record: Record<string, unknown> | undefined;
    try {
      record = object(JSON.parse(line));
    } catch {
      return undefined;
    }
    if (record?.type !== "context.append_loop_event") continue;
    const event = object(record.event);
    if (event?.type !== "step.begin" && event?.type !== "step.end") continue;
    if (!count(record.time) || record.time < 1_000_000_000_000 || typeof event.uuid !== "string") return undefined;
    if (event.type === "step.begin") {
      if (open.has(event.uuid)) return undefined;
      open.set(event.uuid, record.time);
      continue;
    }
    const start = open.get(event.uuid);
    if (start === undefined || record.time < start) return undefined;
    open.delete(event.uuid);
    const failed = typeof event.finishReason === "string" && ["error", "aborted", "cancelled", "interrupted"].includes(event.finishReason);
    const counts = typeof event.finishReason === "string" && !failed ? stepCounts(event.usage) : undefined;
    result.push({ start, end: record.time, ...(counts ? { counts } : {}), ...(failed ? { failed: true as const } : {}) });
  }
  for (const start of open.values()) result.push({ start, end: Number.POSITIVE_INFINITY });
  return result;
}

/** Must cover the whole gateway request. A small clock allowance covers clocks on different nodes. */
const CLOCK_ALLOWANCE_MS = 500;
export const MAX_KIMI_STEP_MS = 300_000;

export interface KimiRequestWindow {
  end: number;
  latency: number;
}

function covers(step: KimiStep, request: KimiRequestWindow): boolean {
  return request.latency >= 0 && step.start <= request.end - request.latency + CLOCK_ALLOWANCE_MS && step.end >= request.end - CLOCK_ALLOWANCE_MS;
}

export type KimiStepMiss = "no_step" | "ambiguous_steps" | "step_no_usage" | "error_step";

/** Same rule as `matchKimiStep`, with the reason for each miss. */
export function explainKimiStep(request: KimiRequestWindow, steps: readonly KimiStep[], requests: readonly KimiRequestWindow[]): { counts: UsageCounts } | { miss: KimiStepMiss } {
  const matches = steps.filter((step) => covers(step, request));
  if (matches.length === 0) return { miss: "no_step" };
  if (matches.length !== 1) return { miss: "ambiguous_steps" };
  const step = matches[0]!;
  if (step.end - step.start > MAX_KIMI_STEP_MS || requests.filter((other) => covers(step, other)).length !== 1) return { miss: "ambiguous_steps" };
  if (step.counts) return { counts: step.counts };
  return { miss: step.failed ? "error_step" : "step_no_usage" };
}

/** Call with all steps and ledger requests of the same session, including rows that already have usage. */
export function matchKimiStep(request: KimiRequestWindow, steps: readonly KimiStep[], requests: readonly KimiRequestWindow[]): UsageCounts | undefined {
  const result = explainKimiStep(request, steps, requests);
  return "counts" in result ? result.counts : undefined;
}
