import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { parseGeminiUltraUsage, type GeminiUltraUsage } from "./gemini-ultra-report.ts";

const PROVIDER = "google-ai-ultra";
const OMP = "/usr/local/bin/omp";
const COMMAND_TIMEOUT_MS = 8_000;
const CACHE_MS = 60_000;
// omp itself caches successful Ultra reads for two minutes.
const MAX_AGE_MS = 5 * 60_000;
const MAX_OUTPUT_BYTES = 256 * 1024;

const record = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
const subject = (v: unknown): v is string =>
  typeof v === "string" && /^[A-Za-z0-9_-]{1,255}$/.test(v);
const subjectKey = (v: string): string => createHash("sha256").update(v).digest("hex");
const current = (v: GeminiUltraUsage, now: number): boolean =>
  v.capturedAt <= now && now - v.capturedAt < MAX_AGE_MS && (v.resetAt === undefined || v.resetAt > now);

function monthlyUsage(report: Record<string, unknown>, accountId: string): GeminiUltraUsage | undefined {
  if (!Array.isArray(report.limits) || report.limits.length !== 1) return undefined;
  const limit = record(report.limits[0]);
  const scope = record(limit?.scope);
  const window = record(limit?.window);
  const amount = record(limit?.amount);
  if (limit?.id !== "monthly" || window?.id !== "monthly" || scope?.windowId !== "monthly" ||
    scope.provider !== PROVIDER || scope.accountId !== accountId || scope.modelId !== undefined ||
    scope.projectId !== undefined || scope.orgId !== undefined || scope.tier !== undefined ||
    scope.shared !== undefined || scope.sharedGroup !== undefined) return undefined;
  if (amount?.unit !== "percent" || amount.limit !== 100) return undefined;
  const { used, remaining, usedFraction, remainingFraction } = amount;
  if (typeof used !== "number" || typeof remaining !== "number" || typeof usedFraction !== "number" ||
    typeof remainingFraction !== "number" || used < 0 || used > 100 || remaining < 0 || remaining > 100 ||
    Math.abs(used * 10 - Math.round(used * 10)) > 1e-8 ||
    Math.abs(used + remaining - 100) > 1e-8 || Math.abs(usedFraction - used / 100) > 1e-8 ||
    Math.abs(remainingFraction - remaining / 100) > 1e-8) return undefined;
  const rawShares = limit.modelUsages;
  if (rawShares !== undefined && !Array.isArray(rawShares)) return undefined;
  return parseGeminiUltraUsage({
    capturedAt: report.fetchedAt,
    remainingPercent: Math.round(remaining * 10) / 10,
    resetAt: window.resetsAt,
    ...(rawShares === undefined ? {} : { modelShares: rawShares.map((item) => {
      const share = record(item);
      return { model: share?.modelId, percent: share?.usedPercentage };
    }) }),
  });
}

/** Keep only the display fields, indexed by a digest of the local Google subject. */
function parseReports(raw: unknown, now: number): Map<string, GeminiUltraUsage | undefined> {
  const values = new Map<string, GeminiUltraUsage | undefined>();
  const json = record(raw);
  const generatedAt = json?.generatedAt;
  if (typeof generatedAt !== "number" || !Number.isSafeInteger(generatedAt) || generatedAt > now ||
    now - generatedAt >= MAX_AGE_MS || !Array.isArray(json?.reports)) return values;
  for (const rawReport of json.reports) {
    const report = record(rawReport);
    if (report?.provider !== PROVIDER) continue;
    const metadataId = record(report.metadata)?.accountId;
    const limits = Array.isArray(report.limits) ? report.limits : [];
    const claims = new Set([metadataId, ...limits.map((limit) => record(record(limit)?.scope)?.accountId)].filter(subject));
    const usage = subject(metadataId) ? monthlyUsage(report, metadataId) : undefined;
    for (const claim of claims) {
      const key = subjectKey(claim);
      const valid = claims.size === 1 && claim === metadataId && usage && usage.capturedAt <= generatedAt && current(usage, now);
      values.set(key, valid && !values.has(key) ? usage : undefined);
    }
  }
  return values;
}

/** One bounded invocation with no inherited gateway environment or input. */
export function readOmpUsage(binary: string, home: string, timeout = COMMAND_TIMEOUT_MS): Promise<unknown> {
  return new Promise((resolve) => {
    const child = execFile(binary, ["usage", "--provider", PROVIDER, "--json", "--no-extensions"], {
      cwd: home,
      env: { HOME: home, PATH: "/usr/bin:/bin" },
      timeout,
      killSignal: "SIGKILL",
      maxBuffer: MAX_OUTPUT_BYTES,
    }, (error, stdout) => {
      if (error) return resolve(undefined);
      try {
        resolve(JSON.parse(stdout));
      } catch {
        resolve(undefined);
      }
    });
    child.stdin?.end();
  });
}

export type GeminiUltraLimits = (identity: string) => Promise<GeminiUltraUsage | undefined>;

export function createGeminiUltraLimits(
  trustedSubject: (identity: string) => Promise<string | undefined>,
  read: () => Promise<unknown>,
  now: () => number = Date.now,
): GeminiUltraLimits {
  let snapshot: { readAt: number; values: Map<string, GeminiUltraUsage | undefined> } | undefined;
  let running: Promise<NonNullable<typeof snapshot>> | undefined;
  return async (identity) => {
    const accountId = await trustedSubject(identity);
    if (!subject(accountId)) return undefined;
    const at = now();
    if (!snapshot || at < snapshot.readAt || at - snapshot.readAt >= CACHE_MS) {
      running ??= read().then((raw) => parseReports(raw, now()), () => new Map<string, GeminiUltraUsage | undefined>())
        .then((values) => snapshot = { readAt: now(), values })
        .finally(() => { running = undefined; });
      await running;
    }
    const usage = snapshot?.values.get(subjectKey(accountId));
    // The AIS login can change while the command is in flight.
    return usage && await trustedSubject(identity) === accountId && current(usage, now()) ? usage : undefined;
  };
}

export function hostOmpUltraLimits(
  env: NodeJS.ProcessEnv,
  trustedSubject: (identity: string) => Promise<string | undefined>,
  now: () => number,
): GeminiUltraLimits | undefined {
  const home = env.HOME;
  if (env.AIS_GATEWAY_HOST_OMP_ULTRA !== "1" || env.KUBERNETES_SERVICE_HOST || !home || !isAbsolute(home)) return undefined;
  return createGeminiUltraLimits(trustedSubject, async () => {
    // All components must be real and root-controlled. A writable parent or symlink can swap the binary.
    for (const path of ["/usr", "/usr/local", "/usr/local/bin", OMP]) {
      const info = await lstat(path);
      if (info.uid !== 0 || (info.mode & 0o022) !== 0) return undefined;
      if (path === OMP ? !info.isFile() || (info.mode & 0o111) === 0 : !info.isDirectory()) return undefined;
    }
    return readOmpUsage(OMP, home);
  }, now);
}
