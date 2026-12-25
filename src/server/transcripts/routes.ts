import type { Hono } from "hono";
import { SQL } from "bun";
import { databaseMetrics } from "../../gateway/pg-db-metrics.ts";
import { createRouteGuard, instrumentSql } from "../../gateway/pg-instrument.ts";
import { applicationName, dbFeaturesFromEnv, GATEWAY_SESSION_URL_ENV, sessionUrlFromEnv, workloadFromEnv } from "../../gateway/pg-routes.ts";
import { missingReaderSettings, readerConfigFromEnv, transcriptAuthConfigFromEnv } from "../../gateway/transcripts/config.ts";
import { S3ObjectStore } from "../../gateway/transcripts/object-store.ts";
import { HttpError } from "../types.ts";
import { ArchiveFormatError, ArchiveReadError, decodeArchiveCursor, PgArchiveReadStore, TranscriptArchive } from "./archive.ts";

/**
 * Routes of the transcript archive (docs/API.md, "Transcript archive"). They read the Postgres index and the object store,
 * never a local folder. Without the settings the status route says what is missing, and the data routes answer 503.
 */
export interface TranscriptRoutesDeps {
  /** Test seam: a ready archive (null means none). */
  archive?: TranscriptArchive | null;
  strict?: boolean;
  env?: Record<string, string | undefined>;
  /** Test seam: the read deadline in ms for every route (default 6 s for lists, 12 s for a transcript). */
  deadlineMs?: number;
  /** Test seam: header name carrying the authenticated principal for raw transcript decrypt routes. */
  authUserHeader?: string;
  /** Test seam: allowed principal values for raw transcript decrypt routes (empty fails closed with 404). */
  allowedUsers?: readonly string[];
}

const SAFE = /^[^\u0000-\u001f\u007f]{1,256}$/;
const SAFE_OBJECT_KEY = /^[^\u0000-\u001f\u007f]{1,1024}$/;

let shared: { key: string; archive: TranscriptArchive } | undefined;

/** One archive for the process, built from the environment on first use. */
function archiveFromEnv(env: Record<string, string | undefined>): TranscriptArchive | undefined {
  const cfg = readerConfigFromEnv(env);
  if (!cfg) return undefined;
  const key = `${cfg.databaseUrl}|${cfg.store.endpoint}|${cfg.store.bucket}|${cfg.store.accessKeyId}`;
  if (shared?.key === key) return shared.archive;
  // The console reads on the transaction route only (plain reads, `SET LOCAL` inside a transaction): no LISTEN, no lock.
  // A session URL also enables statement metrics and the route guard.
  const workload = workloadFromEnv(env, "console");
  const features = dbFeaturesFromEnv(env, sessionUrlFromEnv(env, GATEWAY_SESSION_URL_ENV) !== undefined);
  const options = { max: 2, idleTimeout: 30, connectionTimeout: 10, ...(features.named ? { connection: { application_name: applicationName(workload, "tx") } } : {}) };
  const raw = new SQL(cfg.databaseUrl, options);
  const { startOperation } = databaseMetrics.registerPool("console", options.max, true);
  const sql = instrumentSql(raw, {
    workload,
    route: "tx",
    metrics: databaseMetrics,
    statements: features.instrument,
    guard: features.instrument ? createRouteGuard(databaseMetrics) : undefined,
    startOperation,
  });
  shared = { key, archive: new TranscriptArchive(new PgArchiveReadStore(sql), new S3ObjectStore(cfg.store), { windowBytes: cfg.windowBytes, ...(cfg.ageIdentity ? { ageIdentity: cfg.ageIdentity } : {}) }) };
  return shared.archive;
}

type Query = { req: { query(name: string): string | undefined } };

function textParam(c: Query, name: string, required = false): string | undefined {
  const v = c.req.query(name)?.trim();
  if (!v) {
    if (required) throw new HttpError(400, `${name} is required`);
    return undefined;
  }
  if (!SAFE.test(v)) throw new HttpError(400, `${name} is not valid`);
  return v;
}

const intParam = (c: Query, name: string, fallback: number, min: number, max: number): number => {
  const raw = c.req.query(name);
  const n = raw === undefined ? NaN : Number.parseInt(raw, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
};

/** The archive of this process (settings or test seam), or undefined when the reader settings are missing. */
export function archiveOf(deps: TranscriptRoutesDeps = {}): TranscriptArchive | undefined {
  return deps.archive !== undefined ? (deps.archive ?? undefined) : archiveFromEnv(deps.env ?? process.env);
}

/** The names of the reader settings that are missing (never values). */
export function archiveMissing(deps: TranscriptRoutesDeps = {}): string[] {
  return missingReaderSettings(deps.env ?? process.env);
}

/** The longest a console archive route waits for the index and the object store. A pod route answers in seconds. */
export const ARCHIVE_LIST_DEADLINE_MS = 6_000;
export const ARCHIVE_TRANSCRIPT_DEADLINE_MS = 12_000;

/**
 * Ends a wait with a 504 after `ms` and aborts the work: `work` gets an AbortSignal that fires at the deadline, so an object store read
 * stops at the deadline and frees its socket and buffers. A plain promise is accepted too (it is only dropped).
 */
export async function withDeadline<T>(work: Promise<T> | ((signal: AbortSignal) => Promise<T>), ms: number, what: string): Promise<T> {
  const controller = new AbortController();
  const running = typeof work === "function" ? work(controller.signal) : work;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new HttpError(504, `${what} did not answer in ${Math.round(ms / 1000)} s`));
    }, ms);
  });
  try {
    return await Promise.race([running, late]);
  } finally {
    if (timer) clearTimeout(timer);
    // A late rejection of the dropped work must not become an unhandled rejection.
    running.catch(() => undefined);
  }
}

export function registerTranscriptRoutes(app: Hono, deps: TranscriptRoutesDeps = {}): void {
  const env = (): Record<string, string | undefined> => deps.env ?? process.env;
  const get = (): TranscriptArchive | undefined => archiveOf(deps);
  const need = (): TranscriptArchive => {
    const a = get();
    if (!a) throw new HttpError(503, `the transcript archive is not configured (set ${missingReaderSettings(env()).join(", ")})`);
    return a;
  };
  const wrap = async <T,>(fn: (signal: AbortSignal) => Promise<T>, deadlineMs = ARCHIVE_LIST_DEADLINE_MS): Promise<T> => {
    try {
      return await withDeadline((signal) => fn(signal), deps.deadlineMs ?? deadlineMs, "the transcript archive");
    } catch (err) {
      if (err instanceof HttpError) throw err;
      if (err instanceof ArchiveFormatError) throw new HttpError(400, err.message);
      if (err instanceof ArchiveReadError) throw new HttpError(502, err.message);
      throw new HttpError(502, "the transcript archive could not be read");
    }
  };
  const noStore = { "cache-control": "no-store" };
  const privateNoStore = { "cache-control": "private, no-store" };
  const rawNdjsonHeaders = {
    "content-type": "application/x-ndjson; charset=utf-8",
    "cache-control": "private, no-store",
  };

  /** Fail-closed principal gate for raw transcript decrypt routes. */
  const principalAllowed = (c: { req: { header(name: string): string | undefined } }): boolean => {
    const fromEnv = transcriptAuthConfigFromEnv(env());
    const header = deps.authUserHeader?.trim() || fromEnv.header;
    const allowedUsers = deps.allowedUsers !== undefined
      ? new Set(deps.allowedUsers.map((u) => u.trim()).filter((u) => u.length > 0))
      : fromEnv.allowedUsers;
    if (allowedUsers.size === 0) return false;
    const principal = c.req.header(header)?.trim();
    return !!principal && allowedUsers.has(principal);
  };

  const strictIntParam = (raw: string | undefined, name: string, min: number): number => {
    if (raw === undefined || !/^\d+$/.test(raw.trim())) throw new HttpError(400, `${name} is not valid`);
    const n = Number(raw.trim());
    if (!Number.isSafeInteger(n) || n < min) throw new HttpError(400, `${name} is not valid`);
    return n;
  };

  app.get("/api/transcripts/status", async (c) => {
    const a = get();
    if (!a && deps.strict) need();
    if (!a) return c.json({ enabled: false, missing: missingReaderSettings(env()), nodes: [], generatedAt: new Date().toISOString() }, 200, noStore);
    const nodes = await wrap(() => a.status());
    return c.json({ enabled: true, nodes, generatedAt: new Date().toISOString() }, 200, noStore);
  });

  app.get("/api/transcripts/sessions", async (c) => {
    const a = need();
    const allFlag = c.req.query("all") === "1" || c.req.query("all") === "true";
    const days = intParam(c, "days", 30, 1, 3650);
    const tool = textParam(c, "tool");
    const identity = textParam(c, "identity");
    const node = textParam(c, "node");
    const detectedProject = textParam(c, "detectedProject");
    const cursorRaw = textParam(c, "cursor");
    const cursor = cursorRaw ? decodeArchiveCursor(cursorRaw) : undefined;
    if (cursorRaw && !cursor) throw new HttpError(400, "cursor is not valid");
    const offsetRaw = c.req.query("offset");
    const offset = offsetRaw === undefined ? undefined : Number(offsetRaw);
    if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) throw new HttpError(400, "offset is not valid");
    const out = await wrap(() =>
      a.sessions({
        ...(tool ? { tool } : {}),
        ...(identity ? { identity } : {}),
        ...(node ? { node } : {}),
        ...(detectedProject ? { detectedProject } : {}),
        ...(!allFlag ? { sinceMs: Date.now() - days * 86_400_000 } : {}),
        limit: intParam(c, "limit", 200, 1, 1000),
        ...(offset !== undefined ? { offset } : {}),
        ...(cursor ? { cursor } : {}),
      }),
    );
    return c.json({ enabled: true, days: allFlag ? null : days, ...out, generatedAt: new Date().toISOString() }, 200, noStore);
  });

  app.get("/api/transcripts/part", async (c) => {
    if (!principalAllowed(c)) return c.json({ error: "not found" }, 404, privateNoStore);
    c.header("cache-control", "private, no-store");
    const a = need();
    const objectKeyRaw = c.req.query("objectKey")?.trim();
    const fileIdRaw = c.req.query("fileId");
    const startOffsetRaw = c.req.query("startOffset");
    let lookup: { objectKey: string } | { fileId: number; startOffset: number };
    if (objectKeyRaw) {
      if (!SAFE_OBJECT_KEY.test(objectKeyRaw)) throw new HttpError(400, "objectKey is not valid");
      lookup = { objectKey: objectKeyRaw };
    } else if (fileIdRaw !== undefined || startOffsetRaw !== undefined) {
      lookup = {
        fileId: strictIntParam(fileIdRaw, "fileId", 1),
        startOffset: strictIntParam(startOffsetRaw, "startOffset", 0),
      };
    } else {
      throw new HttpError(400, "objectKey or fileId and startOffset are required");
    }
    const plain = await wrap((signal) => a.rawPart(lookup, { signal }), ARCHIVE_TRANSCRIPT_DEADLINE_MS);
    if (!plain) throw new HttpError(404, "transcript part not found");
    return new Response(Buffer.from(plain.buffer, plain.byteOffset, plain.byteLength), {
      status: 200,
      headers: rawNdjsonHeaders,
    });
  });

  app.get("/api/transcripts/raw", async (c) => {
    if (!principalAllowed(c)) return c.json({ error: "not found" }, 404, privateNoStore);
    c.header("cache-control", "private, no-store");
    const a = need();
    const fileIdRaw = c.req.query("fileId");
    let lookup: { fileId: number } | { node: string; tool: string; identity: string; projectKey: string; sessionId: string; generation?: number };
    if (fileIdRaw !== undefined) {
      lookup = { fileId: strictIntParam(fileIdRaw, "fileId", 1) };
    } else {
      const generationRaw = c.req.query("generation");
      const generation = generationRaw === undefined ? undefined : strictIntParam(generationRaw, "generation", 0);
      lookup = {
        node: textParam(c, "node", true)!,
        tool: textParam(c, "tool", true)!,
        identity: textParam(c, "identity", true)!,
        projectKey: textParam(c, "project", true)!,
        sessionId: textParam(c, "session", true)!,
        ...(generation !== undefined ? { generation } : {}),
      };
    }
    // Bound only the metadata lookup and validation with the short list deadline; do not abort the streaming body after start.
    const stream = await wrap(() => a.rawStream(lookup, { streamSignal: c.req.raw.signal }), ARCHIVE_LIST_DEADLINE_MS);
    if (!stream) throw new HttpError(404, "session not found in the archive");
    return new Response(stream, {
      status: 200,
      headers: rawNdjsonHeaders,
    });
  });

  app.get("/api/transcripts/transcript", async (c) => {
    const a = need();
    const generationRaw = c.req.query("generation");
    const generation = generationRaw === undefined ? undefined : Number.parseInt(generationRaw, 10);
    if (generation !== undefined && (!Number.isInteger(generation) || generation < 0)) throw new HttpError(400, "generation is not valid");
    const maxLineCharsRaw = c.req.query("maxLineChars");
    const maxLineChars = maxLineCharsRaw === undefined ? undefined : Number(maxLineCharsRaw);
    if (maxLineChars !== undefined && (!Number.isSafeInteger(maxLineChars) || maxLineChars < 1)) throw new HttpError(400, "maxLineChars is not valid");
    const key = {
      node: textParam(c, "node", true)!,
      tool: textParam(c, "tool", true)!,
      identity: textParam(c, "identity", true)!,
      projectKey: textParam(c, "project", true)!,
      sessionId: textParam(c, "id", true)!,
      ...(generation !== undefined ? { generation } : {}),
      tail: intParam(c, "tail", 500, 1, 2000),
      ...(maxLineChars !== undefined ? { maxLineChars } : {}),
    };
    const out = await wrap((signal) => a.transcript(key, { signal }), ARCHIVE_TRANSCRIPT_DEADLINE_MS);
    if (!out) throw new HttpError(404, "session not found in the archive");
    return c.json(out, 200, noStore);
  });
}
