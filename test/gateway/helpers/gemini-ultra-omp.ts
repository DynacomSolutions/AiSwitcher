import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAdminApp } from "../../../src/gateway/admin.ts";
import { CredentialCache } from "../../../src/gateway/credentials.ts";
import { GEMINI_ULTRA_QUOTA_UNKNOWN } from "../../../src/gateway/gemini-quota.ts";
import { createGeminiUltraLimits, readOmpUsage } from "../../../src/gateway/gemini-ultra-omp.ts";
import { MemoryGatewayStore } from "../../../src/gateway/store.ts";
import { writeGeminiGrant, type GeminiGrant } from "../../../src/identities/gemini-grant.ts";

export const ULTRA_NOW = Date.parse("2026-12-12T12:00:00.000Z");
export const ULTRA_RESET = Date.parse("2026-12-30T00:00:00.000Z");
export const ULTRA_SUBJECT = "SYNTHETIC_FIXTURE_subject_a";
export const OTHER_SUBJECT = "SYNTHETIC_FIXTURE_subject_b";
const ADMIN = "SYNTHETIC_FIXTURE_ultra_admin";
const ACCOUNT = "sample-ultra";

export function ompReport(remaining = 73.5, resetsAt: number | null = ULTRA_RESET) {
  const used = 100 - remaining;
  return {
    provider: "google-ai-ultra",
    fetchedAt: ULTRA_NOW,
    metadata: { accountId: ULTRA_SUBJECT, email: "sample@example.test" },
    limits: [{
      id: "monthly",
      label: "Monthly allowance",
      scope: { provider: "google-ai-ultra", accountId: ULTRA_SUBJECT, windowId: "monthly", modelId: undefined as string | undefined },
      window: { id: "monthly", label: "Monthly", ...(resetsAt !== null ? { resetsAt } : {}) },
      amount: { used, limit: 100, remaining, usedFraction: used / 100, remainingFraction: 1 - used / 100, unit: "percent" },
      status: remaining === 0 ? "exhausted" : "ok",
      modelUsages: [{ modelId: "gemini-4-neon", usedPercentage: 92.5 }, { modelId: "gemini-4-hydrogen", usedPercentage: 7.5 }],
    }],
  };
}

export const ompPayload = (...reports: unknown[]) => ({
  generatedAt: ULTRA_NOW,
  reports,
  accountsWithoutUsage: [],
  disabledCredentials: [],
  capacity: {},
});

export async function ompLimitsFixture() {
  const home = await mkdtemp(join(tmpdir(), "ais-ultra-omp-"));
  const binary = join(home, "omp");
  const calls = join(home, "calls");
  const payload = join(home, "report.json");
  const grant: GeminiGrant = {
    route: "google-ai-plan",
    accessToken: "SYNTHETIC_FIXTURE_ais_access",
    refreshToken: "SYNTHETIC_FIXTURE_ais_refresh",
    sub: ULTRA_SUBJECT,
    expiresAt: ULTRA_NOW + 300_000,
    mintedAt: ULTRA_NOW,
    dpopKey: { kty: "EC", crv: "P-256", x: "SYNTHETIC_FIXTURE_x", y: "SYNTHETIC_FIXTURE_y", d: "SYNTHETIC_FIXTURE_d" },
  };
  const clean = () => rm(home, { recursive: true, force: true });
  try {
    await writeGeminiGrant(ACCOUNT, grant, home);
    await writeFile(binary, `#!${process.execPath}
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const home = process.env.HOME;
if (process.cwd() !== home || JSON.stringify(process.argv.slice(2)) !== JSON.stringify(["usage", "--provider", "google-ai-ultra", "--json", "--no-extensions"])) process.exit(2);
if (Object.keys(process.env).some((name) => /^(AIS_|OMP_|PI_|GOOGLE_)/.test(name))) process.exit(3);
appendFileSync(join(home, "calls"), "run\\n");
process.stderr.write("SYNTHETIC_FIXTURE_omp_stderr");
const output = readFileSync(join(home, "report.json"), "utf8");
if (output === "hang") setInterval(() => {}, 1000);
else process.stdout.write(output);
`, { mode: 0o700 });
    const creds = new CredentialCache({ resolveConfigDir: async (_provider, identity) =>
      identity === ACCOUNT ? join(home, "gemini", ACCOUNT) : undefined });
    let clock = ULTRA_NOW;
    const geminiUltraLimits = createGeminiUltraLimits((identity) => creds.geminiUltraSubject(identity),
      () => readOmpUsage(binary, home), () => clock);
    const app = createAdminApp({
      store: new MemoryGatewayStore(),
      adminToken: ADMIN,
      now: () => new Date(clock),
      identityState: async () => "ok",
      poolMembers: async (provider) => provider === "gemini" ? [ACCOUNT] : [],
      usageFor: async () => ({ status: "unavailable", windows: [], quotaUnknown: true, error: GEMINI_ULTRA_QUOTA_UNKNOWN, capturedAt: new Date(clock).toISOString() }),
      refreshUsageFor: async () => undefined,
      geminiUltraLimits,
    });
    const headers = { authorization: `Bearer ${ADMIN}` };
    return {
      clean,
      advance: (ms: number) => { clock += ms; },
      setGrant: (fields: Partial<GeminiGrant>) => writeGeminiGrant(ACCOUNT, { ...grant, ...fields }, home),
      write: (raw: unknown) => writeFile(payload, JSON.stringify(raw)),
      writeRaw: (raw: string) => writeFile(payload, raw),
      read: (timeout: number) => readOmpUsage(binary, home, timeout),
      runs: async () => (await Bun.file(calls).text().catch(() => "")).trim().split("\n").filter(Boolean).length,
      limits: (fresh = false) => app.request(`http://admin.test/limits?provider=gemini${fresh ? "&fresh=1" : ""}`, { headers }),
      t3: () => app.request("http://admin.test/t3/quota?provider=gemini", { headers }),
    };
  } catch (error) {
    await clean();
    throw error;
  }
}
