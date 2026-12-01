import { Database } from "bun:sqlite";
import { statSync } from "node:fs";
import { join } from "node:path";
import { AGY_SESSION_ID, agyRecordedLimit } from "../gateway/gemini-acp-limit.ts";
import type { RelayAdapter, TurnOutcome } from "./relay.ts";

const ERROR_STEP = 17;
const PLANNER_RESPONSE_STEP = 15;
const MAX_ERROR_BYTES = 16 * 1024;
const GATEWAY_429 = /^RESOURCE_EXHAUSTED \(code 429\): /;

/** The length-delimited field at a particular level of agy's protobuf record. */
function wireField(bytes: Uint8Array, wanted: number): Uint8Array | undefined {
  let at = 0;
  const varint = (): number => {
    let n = 0;
    for (let i = 0; i < 10 && at < bytes.length; i++) {
      const byte = bytes[at++]!;
      n += (byte & 127) * 128 ** i;
      if (byte < 128) return n;
    }
    return NaN;
  };
  while (at < bytes.length) {
    const tag = varint();
    if (!Number.isSafeInteger(tag) || tag < 8) return undefined;
    const wire = tag % 8;
    if (wire === 0) {
      if (Number.isNaN(varint())) return undefined;
      continue;
    }
    const size = wire === 2 ? varint() : wire === 5 ? 4 : wire === 1 ? 8 : NaN;
    if (!Number.isSafeInteger(size) || at + size > bytes.length) return undefined;
    if (wire === 2 && Math.floor(tag / 8) === wanted) return bytes.subarray(at, at + size);
    at += size;
  }
  return undefined;
}

function readDb<T>(path: string, read: (db: Database) => T): T {
  const db = new Database(path, { readonly: true });
  try {
    return read(db);
  } finally {
    db.close();
  }
}

/** Reads only the last new step in this session's agy 1.5.20 conversation. */
export function agyAdapter(geminiDir: string, now = Date.now): RelayAdapter {
  const path = (session: string) => join(geminiDir, "antigravity-cli", "conversations", `${session}.db`);
  return {
    promptStarting(session) {
      if (!AGY_SESSION_ID.test(session)) return undefined;
      try {
        if (!statSync(path(session), { throwIfNoEntry: false })) return -1;
        return readDb(path(session), (db) => db.query<{ idx: number | null }, []>("SELECT max(idx) AS idx FROM steps").get()?.idx ?? -1);
      } catch {
        return undefined;
      }
    },
    async turnOutcome(session, mark): Promise<TurnOutcome> {
      if (!AGY_SESSION_ID.test(session) || typeof mark !== "number") return undefined;
      const row = readDb(path(session), (db) => db.query<{ step_type: number; payload: Uint8Array | null }, [number, number]>(
        "SELECT step_type, CASE WHEN length(step_payload) <= ? THEN step_payload END AS payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1",
      ).get(MAX_ERROR_BYTES, mark));
      if (!row) return undefined;
      if (row.step_type !== ERROR_STEP) return row.step_type === PLANNER_RESPONSE_STEP ? "ok" : undefined;
      if (!row.payload) return undefined;
      const error = wireField(row.payload, 24);
      const modelError = error && wireField(error, 3);
      const detail = modelError && wireField(modelError, 2);
      if (!detail) return undefined;
      const message = new TextDecoder().decode(detail);
      if (!GATEWAY_429.test(message)) return undefined;
      const limit = agyRecordedLimit(message, session, now());
      if (!limit && message.startsWith("RESOURCE_EXHAUSTED (code 429): AIS Gemini ACP limit v1 ")) return undefined;
      const resetAt = limit?.resetAtMs === undefined ? undefined : new Date(limit.resetAtMs).toISOString();
      const reason = limit?.kind === "quota" ? "Gemini usage limit reached."
        : limit?.kind === "rate" ? "Gemini rate limit reached."
        : "The Gemini request was refused due to a limit.";
      return {
        message: `${reason} ${resetAt ? `Resets at ${resetAt}.` : "Provider reset time unknown."}`,
        status: 429,
        code: "RESOURCE_EXHAUSTED",
        geminiLimit: { ...(resetAt ? { resetAt } : {}) },
      };
    },
  };
}
