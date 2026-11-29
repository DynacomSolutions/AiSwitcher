import { ANTIGRAVITY_CLIENT_USER_AGENT, ANTIGRAVITY_UA_CANDIDATES } from "../identities/gemini-oauth.ts";
import { availableModelsRequest, GEMINI_DAILY_BASE, GEMINI_LIST_METHOD, GEMINI_PROD_BASE, GEMINI_QUOTA_METHOD, mapAvailableModels } from "./gemini-wire.ts";
import type { ProviderCredential } from "./providers/shared.ts";

/**
 * The User-Agent of every Antigravity call of this gateway process (generation, model list, quota summary).
 *
 * The identity is the real Antigravity CLI one (`ANTIGRAVITY_CLIENT_USER_AGENT`, captured from the real `agy` 1.5.20 binary; row 24.447,
 * 30 Nov 2026). It is the default from the first call. Google gates the model catalogue by client version and refuses by User-Agent form
 * (with `antigravity/1.0` the summary and generation answer 200 but the list shrank from 41 to 18 models; an older real string answered
 * 403 VALIDATION_REQUIRED). So the process checks it once with the first working login and keeps the fixed fallback list
 * (`ANTIGRAVITY_UA_CANDIDATES`) for the case that Google refuses it:
 *
 * - For each candidate in order, ONE `fetchAvailableModels` call (daily host, as the route sends it) and ONE `retrieveUserQuotaSummary`
 *   call (production host, as the reading sends it). A candidate is usable only when BOTH answer 200; its score is the number of models.
 * - The real client identity (the first candidate) wins at once when it is usable: 2 calls. It is left ONLY when one of its calls
 *   answers 403 (Google refuses the string). Any other failure (no answer, timeout, 429, 5xx) keeps it and tries nothing else.
 * - After a 403 the others are tried (at most 6 calls in all, in sequence, no retry) and the usable one with the most models wins;
 *   a tie goes to the earlier candidate.
 * - No usable candidate, or any failure of the run itself: the real client identity stays (a refusal of every string says nothing about
 *   which one is right, and the real one is the identity of the real client).
 * - One log line `gemini-ua-calibrated` (the chosen string, the model count, the status of each call; never a token, project or id).
 * - `AIS_GATEWAY_GEMINI_USER_AGENT` always wins and switches the calibration off.
 *
 * Only strings of the candidate list are ever sent. The state is per process; a restart calibrates again.
 */

const CALL_TIMEOUT_MS = 10_000;

let chosen: string | undefined;
let started = false;

/** The User-Agent for a gateway call: the env override, else the calibrated string, else the real client identity. */
export function geminiUserAgent(env: Record<string, string | undefined> = process.env): string {
  return env.AIS_GATEWAY_GEMINI_USER_AGENT?.trim() || chosen || ANTIGRAVITY_CLIENT_USER_AGENT;
}

/** The calibrated string, when the calibration has chosen one. Tests and the log read it. */
export function calibratedGeminiUserAgent(): string | undefined {
  return chosen;
}

/** Pins the string for the rest of this process, after a generation retry showed that Google accepts it where it refused the default. */
export function pinGeminiUserAgent(ua: string): void {
  chosen = ua;
}

/** Tests only: forget the calibration so the next start runs it again. */
export function resetGeminiUserAgentCalibration(): void {
  chosen = undefined;
  started = false;
}

interface Trial {
  ua: string;
  /** HTTP status of the model list call, or 0 when no answer came. */
  list: number;
  /** HTTP status of the summary call, or 0 when no answer came. */
  summary: number;
  models: number;
}

async function call(doFetch: typeof fetch, url: string, ua: string, cred: ProviderCredential, body: string): Promise<Response | undefined> {
  try {
    return await doFetch(url, {
      method: "POST",
      headers: { "user-agent": ua, authorization: `Bearer ${cred.accessToken}`, "content-type": "application/json", "accept-encoding": "gzip" },
      body,
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
      redirect: "manual",
    });
  } catch {
    return undefined;
  }
}

async function drop(res: Response | undefined): Promise<void> {
  await res?.body?.cancel().catch(() => undefined);
}

async function trial(ua: string, cred: ProviderCredential, doFetch: typeof fetch): Promise<Trial> {
  const project = cred.projectId ?? "";
  const body = availableModelsRequest(project).body;
  const list = await call(doFetch, `${GEMINI_DAILY_BASE}/v1internal:${GEMINI_LIST_METHOD}`, ua, cred, body);
  let models = 0;
  if (list?.ok) {
    try {
      models = mapAvailableModels(await list.json())?.models.length ?? 0;
    } catch {
      models = 0;
    }
  } else await drop(list);
  const summary = await call(doFetch, `${GEMINI_PROD_BASE}/v1internal:${GEMINI_QUOTA_METHOD}`, ua, cred, JSON.stringify({ project }));
  await drop(summary);
  return { ua, list: list?.status ?? 0, summary: summary?.status ?? 0, models };
}

export interface CalibrationDeps {
  /** The first working login's credential. Undefined: nothing to calibrate with, the default stays. */
  credential: ProviderCredential | undefined;
  fetch?: typeof fetch;
  log?: (line: string) => void;
  env?: Record<string, string | undefined>;
}

/**
 * Chooses the User-Agent for this process (see the top of this file). Runs at most once per process: a second call returns the choice
 * of the first. Never throws. Returns the chosen string.
 */
export async function calibrateGeminiUserAgent(deps: CalibrationDeps): Promise<string> {
  const env = deps.env ?? process.env;
  const override = env.AIS_GATEWAY_GEMINI_USER_AGENT?.trim();
  if (override) return override;
  if (started) return chosen ?? ANTIGRAVITY_CLIENT_USER_AGENT;
  const cred = deps.credential;
  if (!cred?.projectId || !cred.accessToken) return ANTIGRAVITY_CLIENT_USER_AGENT;
  started = true;
  const doFetch = deps.fetch ?? fetch;
  const trials: Trial[] = [];
  const usable = (t: Trial): boolean => t.list === 200 && t.summary === 200;
  try {
    for (const ua of ANTIGRAVITY_UA_CANDIDATES) {
      const t = await trial(ua, cred, doFetch);
      trials.push(t);
      if (ua === ANTIGRAVITY_CLIENT_USER_AGENT) {
        // The real client identity wins as soon as Google accepts it. It is left ONLY when Google refuses it (403 on a call). A timeout,
        // a 429 or a 5xx says nothing about the string: a short fault at start must not lock the process onto an older catalogue.
        if (usable(t) || (t.list !== 403 && t.summary !== 403)) break;
      }
    }
  } catch {
    // a failure of the run itself: the real client identity stays
  }
  let best: Trial | undefined;
  for (const t of trials) if (usable(t) && (best === undefined || t.models > best.models)) best = t;
  chosen = best?.ua ?? ANTIGRAVITY_CLIENT_USER_AGENT;
  deps.log?.(JSON.stringify({
    event: "gemini-ua-calibrated",
    userAgent: chosen,
    models: best?.models ?? 0,
    ...(best ? {} : { fallback: true }),
    tried: trials.map((t) => ({ userAgent: t.ua, list: t.list, summary: t.summary, models: t.models })),
  }));
  return chosen;
}
