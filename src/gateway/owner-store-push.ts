import { readFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join, relative, sep } from "node:path";
import { memberDir, memberLoginFile, type MemberStoreTool } from "../identities/gateway-members.ts";
import { hostStoreConfig, type HostStoreConfig } from "./host-sync.ts";
import { HttpHomeStore } from "./home-store-http.ts";
import { sha256Hex, type HomeStoreClient } from "./home-store.ts";
import { REPLACED_MARKER_FILE } from "./home-mirror.ts";

/**
 * Pushes a member-store login the owner just adopted into the credential store through the gateway admin API, replacing the rows at once so
 * cluster gateways serve the new account at once. Each row is replaced by compare-and-swap on the
 * version just read (account key `<tool>/<identity>` unchanged). Never throws: the local write stands. A failed push does NOT reach
 * the database by itself (the host sync never creates a row); the note names the retry commands (RETRY).
 */

export interface OwnerPushOptions {
  root: string;
  home?: string;
  /** Tests: an open store instead of one made from the config. */
  store?: HomeStoreClient;
  /** Tests: a config instead of the environment and ~/.secrets. */
  config?: HostStoreConfig | undefined;
  env?: Record<string, string | undefined>;
  secretsPath?: string;
}

const ATTEMPTS = 3;
/**
 * The host sync never creates a row, so a failed adopt push reaches the database only through a retry. The host file stays as it
 * is (host sync keeps a login that is not fresher than its row). Both commands skip a grant that is not fresher than the row.
 */
const RETRY =
  "the login is not in the PostgreSQL store yet and the local copy is kept (the sync never overwrites a login that is not fresher than its row): " +
  "on a host with direct database access run `ais gateway store import` (needs AIS_GATEWAY_DATABASE_URL and AIS_GATEWAY_STORE_KEY set), " +
  "on a host with only the gateway admin address run `ais gateway store sync --once` (needs AIS_GATEWAY_STORE_KEY plus AIS_GATEWAY_ADMIN_URL and AIS_GATEWAY_ADMIN_TOKEN, " +
  "set in the environment or ~/.secrets: `ais gateway store setup` writes only AIS_GATEWAY_STORE_DATABASE_URL and AIS_GATEWAY_STORE_KEY); " +
  "both push it only when its grant is fresher than the row, otherwise sign that account in again";

/** An open store, from the options or the process config. `reason` is set when this process has no usable store. */
async function openStore(opts: OwnerPushOptions): Promise<{ store?: HomeStoreClient; own: boolean; reason?: string }> {
  if (opts.store) return { store: opts.store, own: false };
  const cfg = "config" in opts ? opts.config : await hostStoreConfig(opts.env ?? process.env, opts.secretsPath);
  if (!cfg) return { own: false, reason: "no store config in this process (the gateway store key and admin address are not set)" };
  if (cfg.databaseUrl) {
    // The direct database path, only with AIS_GATEWAY_STORE_DIRECT=1 (host-sync.ts).
    const { PgHomeStore } = await import("./home-store.ts");
    return { store: new PgHomeStore(cfg.databaseUrl, cfg.key, `owner-adopt:${hostname()}:${process.pid}`), own: true };
  }
  return { store: new HttpHomeStore({ url: cfg.admin!.url, token: cfg.admin!.token, key: cfg.key }), own: true };
}

/** Replaces one row by compare-and-swap on the version just read (null when the row is new). False when it kept changing. */
async function putRow(store: HomeStoreClient, relPath: string, content: Buffer, account: string, kind: "login" | "marker" | "derived"): Promise<boolean> {
  for (let i = 0; i < ATTEMPTS; i++) {
    const [row] = await store.get([relPath]);
    if (row && row.sha256 === sha256Hex(content)) return true;
    const r = await store.put(relPath, content, { account, kind, expectedVersion: row ? row.version : null });
    if (r.ok) return true;
  }
  return false;
}

export interface FirstLoginPush {
  ok: boolean;
  /** A short reason or count; never holds a token. */
  note: string;
}

/**
 * Puts a first sign-in into the credential store through the gateway admin API: the login rows of a member that has no
 * store copy yet (the console signed a new pool member in). The content comes from the given folder files, not from a
 * member-store folder, so no second copy of the login is written. Same rows, account key and compare-and-swap as
 * pushOwnerLogin (a new row is created with expectedVersion null), but the outcome is structured: ok is false when no row
 * was written, so the caller must report an error and leave the folder alone.
 */
export async function pushFirstLogin(tool: MemberStoreTool, name: string, folder: string, opts: OwnerPushOptions): Promise<FirstLoginPush> {
  const home = opts.home ?? homedir();
  let opened: { store?: HomeStoreClient; own: boolean } = { own: false };
  try {
    const open = await openStore(opts);
    if (!open.store) return { ok: false, note: open.reason ?? "no store" };
    opened = open;
    const store = open.store;
    const dir = memberDir(tool, name, opts.root);
    // The record file goes first, the login file last: a row for the login means the account is complete.
    const files = [...(tool === "claude" ? [".claude.json"] : []), memberLoginFile(tool)];
    let pushed = 0;
    for (const file of files) {
      const content = await readFile(join(folder, file)).catch(() => undefined);
      if (!content || content.length === 0) {
        if (file === memberLoginFile(tool)) return { ok: false, note: `the folder holds no ${file} to hand over` };
        continue;
      }
      const rel = relative(home, join(dir, file));
      if (rel === "" || rel.startsWith("..") || rel.startsWith(sep)) return { ok: false, note: "the member store path is outside HOME, so the store row path cannot be formed" };
      if (!(await putRow(store, rel.split(sep).join("/"), content, `${tool}/${name}`, "login"))) return { ok: false, note: `the store row for ${file} kept changing` };
      pushed++;
    }
    return { ok: true, note: `pushed ${pushed} file${pushed === 1 ? "" : "s"} to the PostgreSQL store` };
  } catch (err) {
    return { ok: false, note: `could not reach the store (${err instanceof Error ? err.name : "error"})` };
  } finally {
    if (opened.own) await opened.store?.close().catch(() => undefined);
  }
}

export async function pushOwnerLogin(tool: MemberStoreTool, name: string, opts: OwnerPushOptions): Promise<string> {
  const home = opts.home ?? homedir();
  let store = opts.store;
  let own = false;
  try {
    if (!store) {
      const cfg = "config" in opts ? opts.config : await hostStoreConfig(opts.env ?? process.env, opts.secretsPath);
      if (!cfg) return `no store config in this process, so ${RETRY}`;
      if (cfg.databaseUrl) {
        // The direct database path, only with AIS_GATEWAY_STORE_DIRECT=1 (host-sync.ts).
        const { PgHomeStore } = await import("./home-store.ts");
        store = new PgHomeStore(cfg.databaseUrl, cfg.key, `owner-adopt:${hostname()}:${process.pid}`);
      } else store = new HttpHomeStore({ url: cfg.admin!.url, token: cfg.admin!.token, key: cfg.key });
      own = true;
    }
    const dir = memberDir(tool, name, opts.root);
    // The marker goes first, so the guard is in the store before the new login lands.
    const files = [REPLACED_MARKER_FILE, memberLoginFile(tool), ...(tool === "claude" ? [".claude.json"] : [])];
    const pushed: string[] = [];
    for (const file of files) {
      const abs = join(dir, file);
      const rel = relative(home, abs);
      if (rel === "" || rel.startsWith("..") || rel.startsWith(sep)) return "the member store is outside HOME, so the store row path cannot be formed; nothing was pushed to the PostgreSQL store";
      const content = await readFile(abs).catch(() => undefined);
      if (!content) continue;
      const relPath = rel.split(sep).join("/");
      const kind = file === REPLACED_MARKER_FILE ? "marker" : "login";
      let done = false;
      for (let i = 0; i < ATTEMPTS && !done; i++) {
        const [row] = await store.get([relPath]);
        if (row && row.sha256 === sha256Hex(content)) {
          done = true;
          break;
        }
        const r = await store.put(relPath, content, { account: `${tool}/${name}`, kind, expectedVersion: row ? row.version : null });
        done = r.ok;
      }
      if (!done) return `the PostgreSQL store row for ${relPath} kept changing; ${RETRY}`;
      pushed.push(relPath);
    }
    return `pushed ${pushed.length} file${pushed.length === 1 ? "" : "s"} to the PostgreSQL store`;
  } catch (err) {
    return `could not push to the PostgreSQL store (${err instanceof Error ? err.name : "error"}); ${RETRY}`;
  } finally {
    if (own) await store?.close().catch(() => undefined);
  }
}

/**
 * Puts one file that is not a claude or codex member login (the Google One AI grant, row kind login, or a marker beside it, row
 * kind marker) into the credential store through the same admin route, by compare-and-swap. `abs` must lie under HOME so the row path can be formed. The note
 * never holds a token.
 */
export async function pushLoginFile(account: string, abs: string, opts: OwnerPushOptions, kind: "login" | "marker" = "login"): Promise<FirstLoginPush> {
  const home = opts.home ?? homedir();
  let opened: { store?: HomeStoreClient; own: boolean } = { own: false };
  try {
    const open = await openStore(opts);
    if (!open.store) return { ok: false, note: open.reason ?? "no store" };
    opened = open;
    const content = await readFile(abs).catch(() => undefined);
    if (!content || content.length === 0) return { ok: false, note: "the login file is empty or missing" };
    const rel = relative(home, abs);
    if (rel === "" || rel.startsWith("..") || rel.startsWith(sep)) return { ok: false, note: "the login path is outside HOME, so the store row path cannot be formed" };
    if (!(await putRow(open.store, rel.split(sep).join("/"), content, account, kind))) return { ok: false, note: "the store row kept changing" };
    return { ok: true, note: "pushed 1 file to the PostgreSQL store" };
  } catch (err) {
    return { ok: false, note: `could not reach the store (${err instanceof Error ? err.name : "error"})` };
  } finally {
    if (opened.own) await opened.store?.close().catch(() => undefined);
  }
}

/**
 * Puts a row whose content the caller made (kind derived, for example the OpenCode Go key built from the renewed Console grant)
 * into the credential store through the same admin route, by compare-and-swap. `abs` only forms the row path and must lie
 * under HOME. Nothing is read from the host disk. The note never holds a token.
 */
export async function pushDerivedRow(account: string, abs: string, content: Buffer, opts: OwnerPushOptions): Promise<FirstLoginPush> {
  const home = opts.home ?? homedir();
  let opened: { store?: HomeStoreClient; own: boolean } = { own: false };
  try {
    const open = await openStore(opts);
    if (!open.store) return { ok: false, note: open.reason ?? "no store" };
    opened = open;
    const rel = relative(home, abs);
    if (rel === "" || rel.startsWith("..") || rel.startsWith(sep)) return { ok: false, note: "the path is outside HOME, so the store row path cannot be formed" };
    if (!(await putRow(open.store, rel.split(sep).join("/"), content, account, "derived"))) return { ok: false, note: "the store row kept changing" };
    return { ok: true, note: "pushed 1 file to the PostgreSQL store" };
  } catch (err) {
    return { ok: false, note: `could not reach the store (${err instanceof Error ? err.name : "error"})` };
  } finally {
    if (opened.own) await opened.store?.close().catch(() => undefined);
  }
}
