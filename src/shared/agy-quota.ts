/** Private metadata between the agy relay and its authenticated Gemini gateway app. */
export const AGY_QUOTA_HEADER = "x-ais-agy-quota";
export const AGY_QUOTA_PATH = "/ais/agy-quota";
export const AGY_QUOTA_TTL_MS = 60_000;

export function agyQuotaKey(value: string | null): string | undefined {
  return value && /^[a-f0-9]{32}$/.test(value) ? value : undefined;
}

export function agyQuotaModel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const model = value.replace(/^models\//, "");
  return /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/.test(model) ? model : undefined;
}

export interface AgyQuotaReceipt {
  startedAt: number;
  resetAt: number | null;
}
