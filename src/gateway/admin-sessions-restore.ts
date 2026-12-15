import type { Hono } from "hono";
import type { GatewayMetrics } from "./metrics.ts";
import { decodePartBytes, PartReadError, type PartSource } from "./sessions/part-reader.ts";
import { hasBadText, INT4_MAX, type SessionsRestoreStore } from "./sessions/session-store.ts";
import { openPart, SealError } from "./transcripts/seal.ts";

/**
 * Admin routes that read a stored session back, so a pod can fetch a session file before a provider resumes it. They sit under
 * `/sessions/v1/restore`, behind the admin token or the restore token (admin.ts), and answer 404 until the restore token is set
 * (`AIS_GATEWAY_SESSIONS_RESTORE_TOKEN`) and the object store settings are complete. The restore token opens these two GET routes
 * and nothing else. The ingest token does not open them.
 *
 * - GET /sessions/v1/restore?kind=&ref=               The manifest of the CURRENT generation: `{kind, sessionRef, generation, totalBytes,
 *                                                     totalLines, headSha256, updatedAt, parts: [{startOffset, endOffset, plainBytes, plainSha256}],
 *                                                     paths: [{node, root, relPath}]}`. Parts are in order and contiguous from 0.
 * - GET /sessions/v1/restore/part?kind=&ref=&generation=&start=
 *                                                     The plain bytes of the part that starts at `start`. The gateway reads the object, decrypts
 *                                                     it with the age identity, unzips it and checks the length and SHA-256 against the index
 *                                                     BEFORE it sends any byte. A mismatch or a missing object is a 502 and nothing is sent.
 */

export const RESTORE_KINDS = [
  "claude",
  "codex",
  "gemini",
  "pi",
  "kimi",
  "zai",
  "crush",
  "zcode",
  "grok",
  "opencode",
  "subq",
  "cursor",
  "grokbuild",
] as const;

export interface SessionsRestoreDeps {
  store: SessionsRestoreStore;
  /** Where `ais_session_*` encrypted part objects come from. Optional when only transcript restore is configured. */
  source?: PartSource;
  /** The age identity that decrypts `ais_session_*` parts. Never logged. */
  identity?: string;
  /** Where `ais_transcript_*` part objects come from when falling back to the unified transcript archive. */
  transcriptSource?: PartSource;
  /** The age identity that decrypts `ais_transcript_*` parts. Falls back to `identity`. Never logged. */
  transcriptIdentity?: string;
  now?(): Date;
  metrics?: Pick<GatewayMetrics, "sessionsRestoreRequest" | "sessionsRestoreBytes" | "sessionsRestoreError">;
}

type Outcome = "ok" | "unknown" | "bad_request" | "error";

const text = (v: string | undefined, max: number): string | undefined => (v !== undefined && v.length > 0 && v.length <= max && !hasBadText(v) ? v : undefined);
const whole = (v: string | undefined, max: number): number | undefined => {
  if (v === undefined || !/^\d{1,16}$/.test(v)) return undefined;
  const n = Number(v);
  return Number.isSafeInteger(n) && n <= max ? n : undefined;
};

/** The session a request names, or the message that names the problem. */
function sessionOf(kind: string | undefined, ref: string | undefined): { kind: string; ref: string } | string {
  if (!kind || !(RESTORE_KINDS as readonly string[]).includes(kind)) return `kind must be one of ${RESTORE_KINDS.join(", ")}`;
  const r = text(ref, 512);
  if (!r) return "ref must be a text of 1 to 512 characters with no control characters";
  return { kind, ref: r };
}

export function registerSessionsRestore(hono: Hono, deps: SessionsRestoreDeps | undefined): void {
  if (!deps) {
    // The feature is off: the routes do not exist, for every caller that passes the token check.
    hono.all("/sessions/v1/restore", () => Response.json({ error: "session restore is not enabled" }, { status: 404 }));
    hono.all("/sessions/v1/restore/*", () => Response.json({ error: "session restore is not enabled" }, { status: 404 }));
    return;
  }
  const { store, source, identity, transcriptSource, transcriptIdentity, metrics } = deps;
  const fail = (status: 400 | 404 | 502 | 503, error: string, extra?: object): Response =>
    Response.json({ error, ...extra }, { status, ...(status === 503 ? { headers: { "retry-after": "5" } } : {}) });

  /** Runs one route with its timing and outcome counted. */
  const timed = async (route: "manifest" | "part", fn: () => Promise<{ outcome: Outcome; res: Response }>): Promise<Response> => {
    const t0 = performance.now();
    let result: { outcome: Outcome; res: Response };
    try {
      result = await fn();
    } catch {
      // A failed read of the index. No detail leaves the gateway.
      metrics?.sessionsRestoreError?.("store");
      result = { outcome: "error", res: fail(503, "the session store is unavailable") };
    }
    metrics?.sessionsRestoreRequest?.(route, result.outcome, (performance.now() - t0) / 1000);
    return result.res;
  };

  hono.get("/sessions/v1/restore", (c) =>
    timed("manifest", async () => {
      const s = sessionOf(c.req.query("kind"), c.req.query("ref"));
      if (typeof s === "string") return { outcome: "bad_request", res: fail(400, s) };
      const f = await store.restoreFile(s.kind, s.ref);
      if (!f) return { outcome: "unknown", res: fail(404, "unknown_session") };
      // The index must describe one gapless range from byte 0 to the committed end. Anything else is a defect: refuse it.
      let at = 0;
      let lines = 0;
      for (const p of f.parts) {
        if (p.startOffset !== at || p.endOffset <= p.startOffset || p.plainBytes !== p.endOffset - p.startOffset) at = -1;
        if (at < 0) break;
        at = p.endOffset;
        lines += p.lines;
      }
      if (at < 0 || at !== f.committedBytes) {
        metrics?.sessionsRestoreError?.("store");
        return { outcome: "error", res: fail(502, "index_inconsistent") };
      }
      return {
        outcome: "ok",
        res: c.json({
          kind: s.kind,
          sessionRef: s.ref,
          generation: f.generation,
          totalBytes: at,
          totalLines: f.committedLines || lines,
          headSha256: f.headSha256,
          updatedAt: f.updatedAt === null ? null : new Date(f.updatedAt).toISOString(),
          parts: f.parts.map((p) => ({ startOffset: p.startOffset, endOffset: p.endOffset, plainBytes: p.plainBytes, plainSha256: p.plainSha256 })),
          paths: f.paths.map((p) => ({ node: p.node, root: p.root, relPath: p.relPath })),
        }),
      };
    }),
  );

  hono.get("/sessions/v1/restore/part", (c) =>
    timed("part", async () => {
      const s = sessionOf(c.req.query("kind"), c.req.query("ref"));
      if (typeof s === "string") return { outcome: "bad_request", res: fail(400, s) };
      const generation = whole(c.req.query("generation"), INT4_MAX);
      if (generation === undefined) return { outcome: "bad_request", res: fail(400, `generation must be a whole number from 0 to ${INT4_MAX}`) };
      const start = whole(c.req.query("start"), Number.MAX_SAFE_INTEGER);
      if (start === undefined) return { outcome: "bad_request", res: fail(400, "start must be the whole-number startOffset of a part") };
      const part = await store.restorePart(s.kind, s.ref, generation, start);
      if (!part) return { outcome: "unknown", res: fail(404, "unknown_part") };
      let plain: Uint8Array;
      try {
        if (part.storage === "transcript") {
          const partSource = transcriptSource ?? source;
          if (!partSource) throw new PartReadError("fetch", "transcript object store is not configured");
          const stored = await partSource.read(part.objectKey);
          plain = await openPart(
            stored,
            {
              plainBytes: part.plainBytes,
              sha256: part.plainSha256,
              objectBytes: part.objectBytes,
              storedSha256: part.storedSha256,
              encrypted: part.encrypted ?? true,
            },
            transcriptIdentity ?? identity,
          );
        } else {
          if (!source) throw new PartReadError("fetch", "session object store is not configured");
          if (!identity) throw new PartReadError("decrypt", "no age identity is set");
          const stored = await source.read(part.objectKey);
          plain = await decodePartBytes(stored, part, identity);
        }
      } catch (e) {
        if (e instanceof SealError) {
          const kind = e.kind === "decrypt" ? "decrypt" : "checksum";
          metrics?.sessionsRestoreError?.(kind);
          return { outcome: "error", res: fail(502, "part_unavailable", { reason: kind }) };
        }
        if (!(e instanceof PartReadError)) throw e;
        // The length and the SHA-256 are checked inside decodePartBytes / openPart: a part that fails any check never reaches the client.
        const kind = e.kind === "decrypt" ? "decrypt" : e.kind === "integrity" ? "checksum" : "store";
        metrics?.sessionsRestoreError?.(kind);
        return { outcome: "error", res: fail(502, "part_unavailable", { reason: kind }) };
      }
      metrics?.sessionsRestoreBytes?.(plain.byteLength);
      return {
        outcome: "ok",
        res: new Response(plain, {
          status: 200,
          headers: { "content-type": "application/octet-stream", "content-length": String(plain.byteLength), "x-plain-sha256": part.plainSha256, "cache-control": "no-store" },
        }),
      };
    }),
  );
}
