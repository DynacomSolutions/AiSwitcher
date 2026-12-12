export interface GeminiUltraUsage {
  capturedAt: number;
  remainingPercent: number;
  resetAt?: number;
  modelShares?: { model: string; percent: number }[];
}

const MODEL = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const percent = (v: unknown): v is number => typeof v === "number" && v >= 0 && v <= 100;
const timestamp = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= 8.64e15;

/** Validate the allowance display fields in the gateway limits response. */
export function parseGeminiUltraUsage(raw: unknown): GeminiUltraUsage | undefined {
  const usage = record(raw);
  if (!usage) return undefined;
  const { capturedAt, remainingPercent, resetAt, modelShares } = usage;
  if (!timestamp(capturedAt) || !percent(remainingPercent)) return undefined;
  if (resetAt !== undefined && (!timestamp(resetAt) || resetAt <= capturedAt)) return undefined;
  if (modelShares === undefined) return { capturedAt, remainingPercent, ...(resetAt !== undefined ? { resetAt } : {}) };
  if (!Array.isArray(modelShares) || modelShares.length === 0 || modelShares.length > 128) return undefined;
  const shares: NonNullable<GeminiUltraUsage["modelShares"]> = [];
  const seen = new Set<string>();
  for (const rawShare of modelShares) {
    const share = record(rawShare);
    if (!share || typeof share.model !== "string" || !MODEL.test(share.model) || !percent(share.percent) || seen.has(share.model)) return undefined;
    shares.push({ model: share.model, percent: share.percent });
    seen.add(share.model);
  }
  return { capturedAt, remainingPercent, ...(resetAt !== undefined ? { resetAt } : {}), modelShares: shares };
}
