import { GEMINI_BLOCKED_FILE, GEMINI_GRANT_FILE, GEMINI_REVOKED_FILE, isGeminiIdentityName, parseGeminiBlocked, parseGeminiGrant, parseGeminiRevoked } from "../identities/gemini-grant.ts";
import { sha256Hex, type HomeStoreClient } from "./home-store.ts";

export interface GeminiUltraUsage {
  capturedAt: number;
  remainingPercent: number;
  resetAt?: number;
  modelShares?: { model: string; percent: number }[];
}

const MAX_AGE_MS = 24 * 60 * 60_000;
const CLOCK_SKEW_MS = 60_000;
const MODEL = /^[a-z0-9][a-z0-9._-]{0,95}$/i;
const PROFILE = /^google:[a-z0-9_-]{1,128}$/i;
const SHARE_PREFIX = "Share of usage so far: ";
const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const percent = (v: unknown): v is number => typeof v === "number" && v >= 0 && v <= 100;
const timestamp = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v <= 8.64e15;

/** Validate the display fields at both the import and limits boundaries. */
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

export interface OpenClawUltraReport {
  profileId: string;
  usage: GeminiUltraUsage;
}

/** The status report also contains unrelated data. Keep only the Google plan usage snapshot. */
export function openClawUltraReport(raw: unknown): OpenClawUltraReport | undefined {
  const summary = record(record(raw)?.usage);
  if (!summary || summary.refreshing === true || !Array.isArray(summary.providers)) return undefined;
  const google = summary.providers.map(record).filter((p) => p?.provider === "google");
  const source = google[0];
  if (google.length !== 1 || !source || source.error || typeof source.authProfileId !== "string" || !PROFILE.test(source.authProfileId) || !Array.isArray(source.windows)) return undefined;
  const monthly = source.windows.map(record).filter((w) => w?.label === "Monthly allowance");
  const window = monthly[0];
  if (monthly.length !== 1 || !window || !percent(window.usedPercent)) return undefined;
  let modelShares: unknown;
  if (source.summary !== undefined) {
    if (typeof source.summary !== "string" || !source.summary.startsWith(SHARE_PREFIX) || !source.summary.endsWith(".")) return undefined;
    modelShares = source.summary.slice(SHARE_PREFIX.length, -1).split(", ").map((part) => {
      const match = /^(\S+) (\d+(?:\.\d+)?)%$/.exec(part);
      return match ? { model: match[1], percent: Number(match[2]) } : undefined;
    });
  }
  const usage = parseGeminiUltraUsage({
    capturedAt: summary.updatedAt,
    remainingPercent: Number((100 - window.usedPercent).toPrecision(15)),
    resetAt: window.resetAt,
    modelShares,
  });
  return usage ? { profileId: source.authProfileId, usage } : undefined;
}

function isCurrent(usage: GeminiUltraUsage, now: number): boolean {
  return usage.capturedAt <= now + CLOCK_SKEW_MS && now - usage.capturedAt < MAX_AGE_MS && (usage.resetAt === undefined || now < usage.resetAt);
}

/** Reports stay with this gateway login's Google subject. A change of account makes the old report invisible. */
export function geminiUltraReports(store: Pick<HomeStoreClient, "get" | "put">) {
  async function read(identity: string) {
    const account = `gemini/${identity}`;
    const member = `.ais/gateway-members/${account}`;
    const grantPath = `${member}/${GEMINI_GRANT_FILE}`;
    const revokedPath = `${member}/${GEMINI_REVOKED_FILE}`;
    const blockedPath = `${member}/${GEMINI_BLOCKED_FILE}`;
    const reportPath = `.ais/console/gemini-ultra/${identity}.json`;
    const rows = await store.get([grantPath, revokedPath, blockedPath, reportPath]);
    const get = (path: string, kind: string) => rows.find((row) => row.path === path && row.kind === kind && row.account === account);
    const grantText = get(grantPath, "login")?.content.toString("utf8");
    const grant = grantText && parseGeminiGrant(grantText);
    const revoked = grant && parseGeminiRevoked(get(revokedPath, "marker")?.content.toString("utf8"), grant);
    const blocked = grant && parseGeminiBlocked(get(blockedPath, "marker")?.content.toString("utf8"), grant);
    const storedRow = get(reportPath, "derived");
    let stored: Record<string, unknown> | undefined;
    try { if (storedRow) stored = record(JSON.parse(storedRow.content.toString("utf8"))); } catch { /* An invalid row can be replaced. */ }
    const profileId = grant && grant.route === "google-ai-plan" && grant.sub && !revoked && !blocked ? `google:${grant.sub}` : undefined;
    return { profileId, reportPath, account, stored, version: storedRow?.version };
  }
  return {
    async usage(identity: string, now: number): Promise<GeminiUltraUsage | undefined> {
      if (!isGeminiIdentityName(identity)) return undefined;
      const { profileId, stored } = await read(identity);
      if (!profileId || stored?.profileHash !== sha256Hex(profileId)) return undefined;
      const usage = parseGeminiUltraUsage(stored.usage);
      return usage && isCurrent(usage, now) ? usage : undefined;
    },
    async save(identity: string, raw: unknown, now: number): Promise<"saved" | "invalid" | "mismatch" | "older"> {
      const input = record(raw);
      const usage = parseGeminiUltraUsage(input?.usage);
      if (!isGeminiIdentityName(identity) || !usage || !isCurrent(usage, now)) return "invalid";
      for (let attempt = 0; attempt < 3; attempt++) {
        const { profileId, reportPath, account, stored, version } = await read(identity);
        if (!profileId || input?.profileId !== profileId) return "mismatch";
        const profileHash = sha256Hex(profileId);
        const previous = stored?.profileHash === profileHash && parseGeminiUltraUsage(stored.usage);
        if (previous && previous.capturedAt >= usage.capturedAt) return "older";
        const body = Buffer.from(JSON.stringify({ profileHash, usage }));
        const result = await store.put(reportPath, body, { kind: "derived", account, expectedVersion: version ?? null });
        if (result.ok) return "saved";
      }
      throw new Error("Concurrent Google AI Ultra report writes");
    },
  };
}
