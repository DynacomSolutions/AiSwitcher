/**
 * Settings of the transcript shipper and of the console reader, from the environment (board row 23.451, release 2).
 * A missing setting throws an error that names the variable and never a value.
 */

export interface ObjectStoreConfig {
  /** S3-compatible endpoint of the HoardDB object store. Set by the deployment, never hard-coded. */
  endpoint: string;
  bucket: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
}

export const DEFAULT_TRANSCRIPT_BUCKET = "ais-agent-transcripts";
export const DEFAULT_TRANSCRIPT_AUTH_USER_HEADER = "x-auth-user";

export interface TranscriptAuthConfig {
  /** Request header carrying the authenticated principal for raw transcript decrypt routes. */
  header: string;
  /** Allowed principal values (trimmed, non-empty). Empty means fail closed (every request gets 404). */
  allowedUsers: ReadonlySet<string>;
}

/** Reads the fail-closed principal gate settings for raw transcript decrypt routes. */
export function transcriptAuthConfigFromEnv(env: Record<string, string | undefined>): TranscriptAuthConfig {
  const header = env.AIS_TRANSCRIPT_AUTH_USER_HEADER?.trim() || DEFAULT_TRANSCRIPT_AUTH_USER_HEADER;
  const raw = env.AIS_TRANSCRIPT_AUTH_ALLOWED_USERS ?? "";
  const allowedUsers = new Set(
    raw
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0),
  );
  return { header, allowedUsers };
}

export interface ShipperConfig {
  /** Read-only mount of the agent identity folders, set only by AIS_TRANSCRIPT_ROOT. */
  root: string;
  /** Name of this node. Labels the index rows and the metrics. */
  node: string;
  store: ObjectStoreConfig;
  /** The transaction route: AIS_GATEWAY_DATABASE_URL. A transaction pooler URL is fine. */
  databaseUrl: string;
  /** The session route (AIS_TRANSCRIPT_SESSION_DATABASE_URL), when set. The shipper holds no session state today; the route is ready for it. */
  sessionDatabaseUrl?: string;
  /** Public age recipient (`age1...`) when client-side age encryption is enabled (`AIS_TRANSCRIPT_ENCRYPT=1`/`true`). Undefined stores plain `.jsonl.gz` / `.sqlite.gz`. The shipper never holds the private key. */
  recipient?: string;
  /** Seconds between two scans of the root. */
  scanSeconds: number;
  /** Files shipped at once. */
  concurrency: number;
  /** Least seconds between two parts of one live file (the first part of a file ships at once). */
  flushGapSeconds: number;
  /** A file that did not change for this long ships its last line even without a final newline. */
  settleSeconds: number;
  /** Plain bytes of one part (cut at a line end; one longer line goes over). */
  partBytes: number;
  healthPort: number;
  /** The health check fails when the ship loop made no progress for this many minutes. */
  stuckMinutes: number;
  /** Seconds to wait between two attempts on a file that failed (doubles up to 15 minutes). */
  retrySeconds: number;
}

const need = (env: Record<string, string | undefined>, name: string): string => {
  const v = env[name]?.trim();
  if (!v) throw new Error(`${name} is not set`);
  return v;
};

const posInt = (v: string | undefined, fallback: number, min = 1, max = Number.MAX_SAFE_INTEGER): number => {
  const n = v === undefined || !/^\s*\d+\s*$/.test(v) ? NaN : Number(v);
  return Number.isSafeInteger(n) ? Math.min(Math.max(n, min), max) : fallback;
};

/** The bucket, endpoint and region, shared by the shipper and the console reader. The key comes from `keyFrom`. */
function storeConfig(env: Record<string, string | undefined>, key: { id: string; secret: string }): ObjectStoreConfig {
  return {
    endpoint: need(env, "AIS_TRANSCRIPT_STORE_URL"),
    bucket: env.AIS_TRANSCRIPT_BUCKET?.trim() || DEFAULT_TRANSCRIPT_BUCKET,
    region: env.AIS_TRANSCRIPT_REGION?.trim() || "auto",
    accessKeyId: key.id,
    secretAccessKey: key.secret,
  };
}

/** True when `AIS_TRANSCRIPT_ENCRYPT` is explicitly `"1"` or `"true"` (case-insensitive, trimmed). */
export function transcriptEncryptEnabled(env: Record<string, string | undefined>): boolean {
  const v = env.AIS_TRANSCRIPT_ENCRYPT?.trim().toLowerCase();
  return v === "1" || v === "true";
}

/** Throws, naming the variable, when a required setting is missing or invalid. */
export function shipperConfigFromEnv(env: Record<string, string | undefined>): ShipperConfig {
  const key = { id: need(env, "AIS_TRANSCRIPT_ACCESS_KEY_ID"), secret: need(env, "AIS_TRANSCRIPT_SECRET_ACCESS_KEY") };
  // Default to plain `.jsonl.gz` / `.sqlite.gz` even when AIS_TRANSCRIPT_AGE_RECIPIENT is still set in the deployment manifest.
  // Encryption is enabled only when AIS_TRANSCRIPT_ENCRYPT is "1" or "true".
  let recipient: string | undefined;
  if (transcriptEncryptEnabled(env)) {
    recipient = need(env, "AIS_TRANSCRIPT_AGE_RECIPIENT");
    // Never accept a private key here: the shipper holds the public recipient only.
    if (!/^age1[0-9a-z]{20,}$/.test(recipient)) throw new Error("AIS_TRANSCRIPT_AGE_RECIPIENT is not an age recipient (age1...)");
  }
  const cfg: ShipperConfig = {
    root: need(env, "AIS_TRANSCRIPT_ROOT"),
    node: need(env, "AIS_TRANSCRIPT_NODE"),
    store: storeConfig(env, key),
    databaseUrl: need(env, "AIS_GATEWAY_DATABASE_URL"),
    ...(env.AIS_TRANSCRIPT_SESSION_DATABASE_URL?.trim() ? { sessionDatabaseUrl: env.AIS_TRANSCRIPT_SESSION_DATABASE_URL.trim() } : {}),
    ...(recipient ? { recipient } : {}),
    scanSeconds: posInt(env.AIS_TRANSCRIPT_SCAN_SECONDS, 20, 1, 3600),
    concurrency: posInt(env.AIS_TRANSCRIPT_CONCURRENCY, 3, 1, 16),
    flushGapSeconds: posInt(env.AIS_TRANSCRIPT_FLUSH_GAP_SECONDS, 30, 0, 3600),
    settleSeconds: posInt(env.AIS_TRANSCRIPT_SETTLE_SECONDS, 300, 1, 86_400),
    partBytes: posInt(env.AIS_TRANSCRIPT_PART_BYTES, 4 * 1024 * 1024, 4096, 16 * 1024 * 1024),
    healthPort: posInt(env.AIS_TRANSCRIPT_HEALTH_PORT, 9464, 0, 65535),
    stuckMinutes: posInt(env.AIS_TRANSCRIPT_STUCK_MINUTES, 10, 1, 1440),
    retrySeconds: posInt(env.AIS_TRANSCRIPT_RETRY_SECONDS, 30, 1, 3600),
  };
  // The stuck limit must be longer than the longest healthy gap between beats: the scan pause plus the call time limits (a start
  // attempt 90 s, a Postgres call 60 s, a store call 120 s) and a margin of 60 s. A shorter limit restarts a healthy container.
  const longestGap = cfg.scanSeconds + 90 + 60 + 120 + 60;
  if (cfg.stuckMinutes * 60 <= longestGap) throw new Error(`AIS_TRANSCRIPT_STUCK_MINUTES times 60 must be more than ${longestGap} (AIS_TRANSCRIPT_SCAN_SECONDS plus the call time limits)`);
  return cfg;
}

export interface ReaderConfig {
  store: ObjectStoreConfig;
  databaseUrl: string;
  /** Optional private age identity (`AGE-SECRET-KEY-1...`) that decrypts legacy encrypted parts. Never logged. */
  ageIdentity?: string;
  /** Plain bytes of the transcript tail that one read decodes (default 4 MiB, at most 16 MiB). */
  windowBytes: number;
}

/** The age identity of the console: the archive's own variable, or the session store identity the console already holds. */
const readerAgeIdentity = (
  env: Record<string, string | undefined>,
): { value: string; source: "AIS_TRANSCRIPT_AGE_IDENTITY" | "AIS_SESSIONS_AGE_IDENTITY" } | undefined => {
  const transcriptId = env.AIS_TRANSCRIPT_AGE_IDENTITY?.trim();
  if (transcriptId) return { value: transcriptId, source: "AIS_TRANSCRIPT_AGE_IDENTITY" };
  const sessionId = env.AIS_SESSIONS_AGE_IDENTITY?.trim();
  if (sessionId) return { value: sessionId, source: "AIS_SESSIONS_AGE_IDENTITY" };
  return undefined;
};

/**
 * Names (never values) of the console reader settings that are missing. There is no fallback from the read key to the
 * shipper write key: the console must hold its own read-only key, so a leaked console cannot write the archive.
 * `AIS_TRANSCRIPT_AGE_IDENTITY` is optional so plain `.jsonl.gz` / `.sqlite.gz` archives read without any age key; when set,
 * legacy `encrypted = true` parts remain readable.
 */
export function missingReaderSettings(env: Record<string, string | undefined>): string[] {
  const missing: string[] = [];
  if (!(env.AIS_TRANSCRIPT_DATABASE_URL?.trim() || env.AIS_GATEWAY_DATABASE_URL?.trim())) missing.push("AIS_TRANSCRIPT_DATABASE_URL");
  if (!env.AIS_TRANSCRIPT_STORE_URL?.trim()) missing.push("AIS_TRANSCRIPT_STORE_URL");
  if (!env.AIS_TRANSCRIPT_READ_ACCESS_KEY_ID?.trim()) missing.push("AIS_TRANSCRIPT_READ_ACCESS_KEY_ID");
  if (!env.AIS_TRANSCRIPT_READ_SECRET_ACCESS_KEY?.trim()) missing.push("AIS_TRANSCRIPT_READ_SECRET_ACCESS_KEY");
  return missing;
}

/**
 * The console reader settings, or undefined when any is missing (`missingReaderSettings` names them). The key is
 * `AIS_TRANSCRIPT_READ_ACCESS_KEY_ID` and `AIS_TRANSCRIPT_READ_SECRET_ACCESS_KEY` only.
 */
export function readerConfigFromEnv(env: Record<string, string | undefined>): ReaderConfig | undefined {
  if (missingReaderSettings(env).length > 0) return undefined;
  const candidate = readerAgeIdentity(env);
  let ageIdentity: string | undefined;
  if (candidate) {
    if (candidate.value.startsWith("AGE-SECRET-KEY-")) {
      ageIdentity = candidate.value;
    } else {
      console.warn(`${candidate.source} is not a valid age identity (expected AGE-SECRET-KEY-...); ignoring it`);
    }
  }
  return {
    store: storeConfig(env, { id: env.AIS_TRANSCRIPT_READ_ACCESS_KEY_ID!.trim(), secret: env.AIS_TRANSCRIPT_READ_SECRET_ACCESS_KEY!.trim() }),
    databaseUrl: (env.AIS_TRANSCRIPT_DATABASE_URL?.trim() || env.AIS_GATEWAY_DATABASE_URL!.trim()),
    ...(ageIdentity ? { ageIdentity } : {}),
    windowBytes: posInt(env.AIS_TRANSCRIPT_READ_WINDOW_BYTES, 4 * 1024 * 1024, 64 * 1024, 16 * 1024 * 1024),
  };
}
