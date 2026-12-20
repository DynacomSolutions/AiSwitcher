import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { access, lstat, mkdir, mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import { aisCacheDir, aisGeminiRegistryPath } from "../shared/ais-home.ts";
import { parseGeminiUltraUsage } from "./gemini-ultra-report.ts";
import type { PoolUsage } from "../identities/pool/adapter.ts";
import type { HomeStoreClient } from "./home-store.ts";
import { geminiBlockedPath, geminiGrantPath, geminiRevokedPath, isGeminiIdentityName, parseGeminiBlocked, parseGeminiGrant, parseGeminiRevoked } from "../identities/gemini-grant.ts";
import { memberStoreRoot } from "../identities/gateway-members.ts";
import { isGatewayAccessToken } from "../identities/claude-gateway-entry.ts";
import { isRetired } from "../identities/retired.ts";
import { parseIdentitiesFile } from "../identities/store.ts";
import { replacedMarkerPath } from "./login-replaced.ts";
import { refreshFingerprints } from "./home-mirror.ts";
import { bounded } from "./refresh-guard.ts";

export const USAGE_OPENCODE_BIN = "/opt/ais/usage-opencode/bin/opencode";
export const GEMINI_ULTRA_QUOTA_UNKNOWN = "OpenCode could not verify the monthly allowance for this Google AI Ultra login.";
export const ULTRA_USAGE_REQUEST_MS = 9_000;
const REQUEST_MS = ULTRA_USAGE_REQUEST_MS;
const MIN_TOKEN_LIFE_MS = 5 * 60_000 + REQUEST_MS;
const LOOPBACK = "127.0.0.1";
const ID = "ais-ultra-usage";
const INTEGRATION = "google-ai-plan";
const MAX_BODY_BYTES = 256 * 1024;

export interface UltraUsageGrant {
  accessToken: string;
  expiresAt: number;
  sub: string;
  binding: string;
}

/** Undefined means another login route. Null means an Ultra login without a usable account binding. */
export type ReadUltraGrant = (identity: string) => Promise<UltraUsageGrant | null | undefined>;

/** Read the authoritative login and markers together. Host or replica login files cannot supply this read. */
export function storedUltraGrantReader(store: Pick<HomeStoreClient, "get">, now: () => number, home = homedir()): ReadUltraGrant {
  return async (identity) => {
    if (!isGeminiIdentityName(identity)) return null;
    const root = memberStoreRoot(home);
    const login = relative(home, geminiGrantPath(identity, root));
    const blocked = relative(home, geminiBlockedPath(identity, root));
    const revoked = relative(home, geminiRevokedPath(identity, root));
    const replaced = relative(home, replacedMarkerPath("gemini", identity, root));
    const registry = relative(home, aisGeminiRegistryPath(home));
    if (![login, blocked, revoked, replaced, registry].every((path) => path.startsWith(".ais/"))) return null;
    const rows = new Map((await bounded(store.get([login, blocked, revoked, replaced, registry]), 1500, "Ultra account store"))
      .map((row) => [row.path, row]));
    const row = rows.get(login);
    if (!row) return null;
    if (row.account !== "gemini/" + identity || row.kind !== "login") return null;
    const loginText = row.content.toString("utf8");
    const grant = parseGeminiGrant(loginText);
    if (!grant) return null;
    if (grant.route !== "google-ai-plan") return undefined;
    const storedRegistry = rows.get(registry);
    if (!storedRegistry || storedRegistry.kind !== "derived" || storedRegistry.account !== null) return null;
    const entry = parseIdentitiesFile(JSON.parse(storedRegistry.content.toString("utf8"))).identities.find((item) => item.name === identity);
    if (!entry || isRetired(entry)) return null;
    const marker = (path: string) => {
      const rowMarker = rows.get(path);
      if (rowMarker && (rowMarker.account !== row.account || rowMarker.kind !== "marker")) throw new Error("Invalid Ultra account marker");
      return rowMarker?.content.toString("utf8");
    };
    if (!grant.sub || !Number.isSafeInteger(grant.expiresAt) || grant.expiresAt <= now() || isGatewayAccessToken(grant.accessToken) ||
      parseGeminiBlocked(marker(blocked), grant) || parseGeminiRevoked(marker(revoked), grant)) return null;
    const replacement = marker(replaced);
    if (replacement !== undefined) {
      const fingerprints = object(JSON.parse(replacement))?.fingerprints;
      if (!Array.isArray(fingerprints) || refreshFingerprints(loginText).some((item) => fingerprints.includes(item))) return null;
    }
    const binding = createHash("sha256").update(JSON.stringify([identity, grant.sub, grant.mintedAt, grant.refreshToken])).digest("hex");
    return { accessToken: grant.accessToken, expiresAt: grant.expiresAt, sub: grant.sub, binding };
  };
}

export const unknownUltraUsage = (now: number, error = GEMINI_ULTRA_QUOTA_UNKNOWN): PoolUsage =>
  ({ status: "unavailable", windows: [], quotaUnknown: true, error, capturedAt: new Date(now).toISOString() });

const object = (value: unknown) =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

async function responseJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("Missing OpenCode response body");
  try {
    if (!response.ok) throw new Error("OpenCode request failed");
    const decoder = new TextDecoder();
    let json = "";
    let size = 0;
    for (let part = await reader.read(); !part.done; part = await reader.read()) {
      size += part.value.byteLength;
      if (size > MAX_BODY_BYTES) throw new Error("OpenCode response too large");
      json += decoder.decode(part.value, { stream: true });
    }
    return JSON.parse(json + decoder.decode());
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

async function absent(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT";
  }
}

/** OpenCode's managed service writes its loopback URL and password to its private state directory. */
async function registration(state: string, pid: number, exited: Promise<number>, signal: AbortSignal) {
  const dir = join(state, "opencode");
  let hasExited = false;
  void exited.then(() => { hasExited = true; });
  while (!hasExited) {
    signal.throwIfAborted();
    if (!(await absent(dir))) {
      const files = (await readdir(dir)).filter((name) => /^service(?:-[a-zA-Z0-9._-]+)?\.json$/.test(name));
      if (files.length > 1) throw new Error("Ambiguous OpenCode service registration");
      if (files[0]) {
        const path = join(dir, files[0]);
        const stat = await lstat(path);
        if (!stat.isFile() || (stat.mode & 0o077) !== 0 || stat.size > 4096) throw new Error("Invalid OpenCode service registration");
        const info = object(await Bun.file(path).json());
        const url = typeof info?.url === "string" ? URL.parse(info.url) : null;
        if (info?.pid !== pid || !url || url.protocol !== "http:" || url.hostname !== LOOPBACK || !url.port ||
          url.pathname !== "/" || url.username || url.password || url.search || url.hash ||
          typeof info.password !== "string" || !/^[a-zA-Z0-9_-]{43}$/.test(info.password)) {
          throw new Error("Invalid OpenCode service registration");
        }
        return { url, authorization: "Basic " + Buffer.from("opencode:" + info.password).toString("base64") };
      }
    }
    await Bun.sleep(30);
  }
  throw new Error("OpenCode did not start");
}

async function readAllowance(binary: string, root: string, grant: UltraUsageGrant, now: () => number, signal: AbortSignal) {
  const home = await realpath(root);
  const state = join(home, "state");
  const child = Bun.spawn([binary, "serve", "--service", "--hostname", LOOPBACK, "--port", "0"], {
    cwd: home,
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    env: {
      HOME: home,
      TMPDIR: home,
      XDG_DATA_HOME: join(home, "data"),
      XDG_STATE_HOME: state,
      XDG_CACHE_HOME: join(home, "cache"),
      XDG_CONFIG_HOME: join(home, "config"),
      OPENCODE_CONFIG_PROJECT_DISABLE: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_FILEWATCHER: "1",
      OPENCODE_DISABLE_FFF: "1",
      OPENCODE_DB: ":memory:",
    },
  });
  try {
    const { url, authorization } = await registration(state, child.pid, child.exited, signal);
    const call = (path: string, payload?: unknown) => fetch(new URL(path, url), {
      headers: { authorization, accept: "application/json", ...(payload === undefined ? {} : { "content-type": "application/json" }) },
      ...(payload === undefined ? {} : { method: "POST", body: JSON.stringify(payload) }),
      redirect: "error", cache: "no-store", proxy: "", signal,
    });
    const list = async (waitForStartup = false) => {
      let response = await call("/api/credential");
      // Registration precedes readiness. Retry only the initial read while the service starts.
      while (waitForStartup && response.status === 503 && response.headers.get("retry-after") === "1") {
        await response.body?.cancel();
        signal.throwIfAborted();
        await Bun.sleep(100);
        response = await call("/api/credential");
      }
      const data = object(await responseJson(response))?.data;
      if (!Array.isArray(data)) throw new Error("Invalid OpenCode credentials");
      return data;
    };
    if ((await list(true)).length !== 0 || grant.expiresAt - now() <= MIN_TOKEN_LIFE_MS) return undefined;
    // The OAuth schema requires a refresh field. Leave it empty and omit the DPoP key required by Google's refresh method.
    // OpenCode receives only the short-lived access token through its authenticated API, in its in-memory database.
    const value = { type: "oauth", methodID: "google", access: grant.accessToken, refresh: "", expires: grant.expiresAt, metadata: { sub: grant.sub } };
    const matches = (entry: unknown): boolean => {
      const row = object(entry);
      const stored = object(row?.value);
      const metadata = object(stored?.metadata);
      return row?.id === ID && row.integrationID === INTEGRATION && row.active === true &&
        stored?.type === value.type && stored.methodID === value.methodID && stored.access === value.access &&
        stored.refresh === "" && stored.expires === value.expires && metadata?.sub === grant.sub &&
        Object.keys(metadata).length === 1;
    };
    const selected = async () => {
      const rows = await list();
      return rows.length === 1 && matches(rows[0]);
    };
    const created = object(await responseJson(await call("/api/credential", { id: ID, integrationID: INTEGRATION, label: "AIS usage", value })));
    if (!matches(created?.data) || !await selected()) return undefined;
    const query = new URLSearchParams({ "location[directory]": home });
    const usage = object(await responseJson(await call("/api/experimental/usage/limits?" + query)));
    if (object(usage?.location)?.directory !== home || !await selected()) return undefined;
    const google = object(object(usage?.data)?.google);
    if (google?.status !== "available" || !Array.isArray(google.models) || google.models.length > 128) return undefined;
    return parseGeminiUltraUsage({
      capturedAt: now(), remainingPercent: google.remainingPercent, resetAt: google.resetsAt,
      modelShares: google.models.length === 0 ? undefined : google.models.map((raw) => ({ model: object(raw)?.modelID, percent: object(raw)?.percent })),
    });
  } finally {
    if (child.exitCode === null) child.kill("SIGKILL");
    await child.exited.catch(() => undefined);
  }
}

/** One isolated process per read, with a fixed process limit per gateway replica. */
export function createOpenCodeUltraReader(readGrant: ReadUltraGrant, now = Date.now, options: { binary?: string; root?: string } = {}) {
  const binary = options.binary ?? USAGE_OPENCODE_BIN;
  const root = options.root ?? aisCacheDir();
  const stopped = new AbortController();
  const active = new Set<Promise<PoolUsage>>();

  async function read(identity: string, grant: UltraUsageGrant): Promise<PoolUsage> {
    let dir: string | undefined;
    try {
      // The pinned Linux CLI also loads /etc/opencode. Refuse to start when it could discover a system plugin.
      if (process.platform !== "linux" || !(await absent("/etc/opencode"))) return unknownUltraUsage(now());
      await access(binary, constants.X_OK);
      await mkdir(root, { recursive: true, mode: 0o700 });
      dir = await mkdtemp(join(root, "usage-opencode-"));
      const signal = AbortSignal.any([stopped.signal, AbortSignal.timeout(REQUEST_MS)]);
      signal.throwIfAborted();
      const usage = await readAllowance(binary, dir, grant, now, signal);
      const current = usage && await readGrant(identity);
      if (usage && current?.binding === grant.binding) {
        return { status: "live", windows: [], capturedAt: new Date(usage.capturedAt).toISOString(), geminiUltra: usage, geminiUltraBinding: grant.binding };
      }
    } catch {
      // OpenCode errors and responses can contain credential material. Use a fixed error.
    } finally {
      if (dir !== undefined) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
    return unknownUltraUsage(now());
  }

  return {
    async read(identity: string): Promise<PoolUsage | undefined> {
      const grant = await readGrant(identity).catch(() => null);
      if (grant === undefined) return undefined;
      if (!grant || grant.expiresAt - now() <= MIN_TOKEN_LIFE_MS || stopped.signal.aborted) return unknownUltraUsage(now());
      if (active.size >= 4) return unknownUltraUsage(now(), "The Google AI Ultra usage reader is busy. Refresh to try again.");
      const reading = read(identity, grant);
      active.add(reading);
      try {
        return await reading;
      } finally {
        active.delete(reading);
      }
    },
    async stop() {
      stopped.abort();
      await Promise.allSettled(active);
    },
  };
}
