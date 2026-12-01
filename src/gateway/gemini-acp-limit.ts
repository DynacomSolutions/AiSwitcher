import { GATEWAY_ERROR_HEADER } from "./errors.ts";

export const AGY_SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const MAX_RESET_MS = 8 * 24 * 3600_000;

/** agy 1.5.20 puts the root ACP session ID on its main generation calls. Title calls have no cascade. */
export function agyCascade(bytes: Uint8Array): string | undefined {
  try {
    const labels = (JSON.parse(new TextDecoder().decode(bytes)) as { labels?: Record<string, unknown> })?.labels;
    const session = labels?.cascade_id;
    if (labels?.client === "antigravity-cli" && labels.root_cascade_id === session &&
        typeof session === "string" && AGY_SESSION_ID.test(session)) return session;
  } catch {
    // An unrecognised request needs no ACP handoff.
  }
  return undefined;
}

export type AgyLimitKind = "quota" | "rate" | "gateway";
export interface AgyLimit {
  kind: AgyLimitKind;
  resetAtMs?: number;
}

/** agy keeps the error message in its typed conversation error step, but drops HTTP headers and error details there. */
export async function agyLimitResponse(res: Response, session: string, limit: AgyLimit, nowMs: number): Promise<Response> {
  const reset = limit.kind === "quota" && limit.resetAtMs !== undefined && Number.isSafeInteger(limit.resetAtMs) &&
    limit.resetAtMs > nowMs && limit.resetAtMs <= nowMs + MAX_RESET_MS
    ? limit.resetAtMs : undefined;
  try {
    const body = await res.clone().json() as { error?: { code?: number; status?: string; message?: string } };
    const error = body?.error;
    if (error?.code !== 429 || error.status !== "RESOURCE_EXHAUSTED") return res;
    const marker = `AIS Gemini ACP limit v1 ${session} ${limit.kind} ${reset ?? "unknown"}.`;
    const message = limit.kind === "quota" ? "Gemini usage limit reached." : limit.kind === "rate" ? "Gemini rate limit reached." : "AIS gateway refused the Gemini request.";
    error.message = `${marker} ${message}${reset === undefined ? "" : ` Resets at ${new Date(reset).toISOString()}.`}`;
    void res.body?.cancel().catch(() => undefined);
    return Response.json(body, { status: 429, headers: adjustedHeaders(res) });
  } catch {
    return res;
  }
}

function adjustedHeaders(res: Response): Headers {
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return headers;
}

/** A gateway refusal with no fresh provider result can report the refusal, but it has no confirmed reset. */
export function agyGatewayLimit(res: Response): AgyLimit {
  return { kind: res.headers.get(GATEWAY_ERROR_HEADER) === "pool_members_held" ? "rate" : "gateway" };
}

const MARKER = /^RESOURCE_EXHAUSTED \(code 429\): AIS Gemini ACP limit v1 ([a-f0-9-]+) (quota|rate|gateway) (unknown|\d{13})\./;

/** Only call this on agy's typed 429 record. ACP message chunks are untrusted. */
export function agyRecordedLimit(message: string, session: string, nowMs: number): AgyLimit | undefined {
  const match = MARKER.exec(message);
  if (!match || match[1] !== session) return undefined;
  const kind = match[2] as AgyLimitKind;
  const resetAtMs = Number(match[3]);
  return kind === "quota" && Number.isSafeInteger(resetAtMs) &&
    resetAtMs > nowMs && resetAtMs <= nowMs + MAX_RESET_MS ? { kind, resetAtMs } : { kind };
}
