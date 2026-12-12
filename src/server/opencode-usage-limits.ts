import { isAbsolute, win32 } from "node:path";
import { parseGeminiUltraUsage } from "../gateway/gemini-ultra-report.ts";
import { HttpError } from "./types.ts";

export interface OpencodeUsageLimitsDeps {
  env?: NodeJS.ProcessEnv;
  fetch?: typeof fetch;
  now?: () => number;
}

const MAX_BODY_BYTES = 256 * 1024;
const unavailable = () => new HttpError(502, "OpenCode usage limits are unavailable");

const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw unavailable();
  const text = new TextDecoder();
  let bytes = 0;
  let json = "";
  try {
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      bytes += part.value.byteLength;
      if (bytes > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => undefined);
        throw unavailable();
      }
      json += text.decode(part.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(json + text.decode()) as unknown;
}

/** One operator-selected location. The console request cannot supply a URL, location or upstream credential. */
export function createOpencodeUsageLimitsReader(deps: OpencodeUsageLimitsDeps = {}) {
  const env = deps.env ?? process.env;
  const origin = URL.parse(env.AIS_OPENCODE_USAGE_URL ?? "");
  const directory = env.AIS_OPENCODE_USAGE_DIRECTORY;
  const enabled = origin && directory && (isAbsolute(directory) || win32.isAbsolute(directory)) &&
    (origin.protocol === "https:" || (origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname))) &&
    origin.pathname === "/" && !origin.username && !origin.password && !origin.search && !origin.hash;

  if (!enabled) return async () => null;
  const endpoint = new URL("/api/experimental/usage/limits", origin);
  endpoint.searchParams.set("location[directory]", directory);
  const headers = new Headers({ accept: "application/json" });
  if (env.AIS_OPENCODE_USAGE_SERVER_PASSWORD) {
    headers.set("authorization", `Basic ${Buffer.from(`opencode:${env.AIS_OPENCODE_USAGE_SERVER_PASSWORD}`).toString("base64")}`);
  }
  const now = deps.now ?? Date.now;

  async function load() {
    try {
      const response = await (deps.fetch ?? fetch)(endpoint, {
        method: "GET", headers, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(6_000),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        if (response.status === 404 || response.status === 405 || response.status === 501) return null;
        throw unavailable();
      }
      const payload = record(await readJson(response));
      if (!payload || record(payload.location)?.directory !== directory) throw unavailable();
      if (payload.data === null) return null;
      const data = record(payload.data);
      if (!data) throw unavailable();
      if (!Object.hasOwn(data, "google")) return null;
      const google = record(data.google);
      if (google?.status !== "available" || !Array.isArray(google.models) || google.models.length > 128) {
        return { status: "unavailable" as const };
      }
      const modelShares = google.models.map((raw) => {
        const model = record(raw);
        return { model: model?.modelID, percent: model?.percent };
      });
      const parsed = parseGeminiUltraUsage({
        capturedAt: now(), remainingPercent: google.remainingPercent, resetAt: google.resetsAt,
        modelShares: modelShares.length ? modelShares : undefined,
      });
      if (!parsed) return { status: "unavailable" as const };
      const { capturedAt: checkedAt, ...allowance } = parsed;
      return { status: "available" as const, checkedAt, ...allowance };
    } catch {
      throw unavailable();
    }
  }

  let pending: ReturnType<typeof load> | undefined;
  return () => pending ??= load().finally(() => { pending = undefined; });
}
