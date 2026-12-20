import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import { credentialPathsForTool } from "../identities/credential-paths.ts";
import { memberDir, isMemberStoreTool, memberLoginFile } from "../identities/gateway-members.ts";
import { REPLACED_MARKER_FILE, refreshFingerprints } from "../gateway/home-mirror.ts";
import { expandPath, translateHostPath } from "../identities/match.ts";
import type { ToolConfig } from "../identities/types.ts";
import { gatewayRegistryIdentity, isGatewayRegistryTool, putGatewayCredential, readGatewayRow, storeFailure, type GatewayRegistryDeps } from "./gateway-registry.ts";
import type { AdoptResult } from "./login-flows.ts";
import { HttpError } from "./types.ts";

/**
 * Gateway mode, console sign-ins (src/server/login-flows.ts). The real CLI of a tool signs in and writes its login into a folder:
 * that folder is scratch on a console pod. When the sign-in finishes, every credential file goes into the PostgreSQL store (one row
 * per file, compare-and-swap) and only then is the scratch copy removed, so the store is the only copy. A store that did not take
 * the login still clears the scratch files (a `finally` block) and the flow ends with an "error" outcome: nothing is reported as saved,
 * and no credential stays on the pod's disk, whether the push worked or not.
 *
 * Row paths: the gateway reads a claude or codex login from its member store (`<ais home>/gateway-members/<tool>/<identity>/`, the
 * same rows `pushFirstLogin` writes) and every other tool's login from the identity folder.
 */

/** The identity of a sign-in, from the store registry. The folder is translated to this process's home, where the real CLI writes. */
export async function gatewayResolveLoginIdentity(toolName: ToolConfig["toolName"], identityName: string, deps: GatewayRegistryDeps): Promise<{ identityName: string; configDir: string; codexLoginMethod?: "device" | "browser" }> {
  if (!isGatewayRegistryTool(toolName)) throw new HttpError(404, `unknown tool "${toolName}"`);
  const { identity } = await gatewayRegistryIdentity(toolName, identityName, deps);
  return {
    identityName: identity.name,
    configDir: translateHostPath(expandPath(identity.configDir)),
    ...(identity.codexLoginMethod ? { codexLoginMethod: identity.codexLoginMethod } : {}),
  };
}

const fail = (why: string): AdoptResult => ({ outcome: "error", message: `signed in, but the gateway store did not take the new login: ${why}. The console's scratch folder was cleared, so nothing is kept on this pod: sign in again` });
const failDirect = (why: string): AdoptResult => ({ outcome: "error", message: `signed in, but the gateway store did not take the new login: ${why}. Sign in again` });

function rowPathOf(abs: string): string {
  const home = homedir();
  const rel = relative(home, abs);
  if (rel === "" || rel.startsWith("..") || rel.startsWith(sep)) {
    throw new HttpError(500, "the identity folder is outside this console's home, so its store row path cannot be formed");
  }
  return rel.split(sep).join("/");
}

/** The credential files of a finished sign-in: `[absolute path in the folder, store row path]`. */
function loginFiles(toolName: ToolConfig["toolName"], identityName: string, configDir: string): Array<{ abs: string; row: string }> {
  if (isMemberStoreTool(toolName)) {
    const dir = memberDir(toolName, identityName);
    const files = [...(toolName === "claude" ? [".claude.json"] : []), memberLoginFile(toolName)];
    return files.map((f) => ({ abs: join(configDir, f), row: rowPathOf(join(dir, f)) }));
  }
  return credentialPathsForTool(toolName, configDir).map((abs) => ({ abs, row: rowPathOf(abs) }));
}

interface StorePushEntry {
  row: string;
  content: string;
  isLogin: boolean;
}

/**
 * Shared push routine: writes any non-login metadata files first, records the
 * replaced-login marker before overwriting a rotated refresh token, and writes
 * the login file last so a row for it means the account is complete.
 */
async function pushLoginEntries(
  toolName: ToolConfig["toolName"],
  identityName: string,
  entries: StorePushEntry[],
  deps: GatewayRegistryDeps,
): Promise<void> {
  const login = isMemberStoreTool(toolName) ? entries.find((e) => e.isLogin) : undefined;
  const ordered = login ? [...entries.filter((e) => e !== login), login] : entries;
  if (login) {
    // The marker goes first, so the guard is in the store before the new login lands.
    const old = await readGatewayRow(login.row, deps);
    if (old !== undefined) {
      const oldFp = refreshFingerprints(old);
      const nextFp = new Set(refreshFingerprints(login.content));
      if (oldFp.length > 0 && !oldFp.some((fp) => nextFp.has(fp))) {
        const markerRow = `${login.row.slice(0, login.row.lastIndexOf("/"))}/${REPLACED_MARKER_FILE}`;
        await putGatewayCredential(toolName, identityName, markerRow, deps, (current) => {
          let earlier: string[] = [];
          try {
            const m = current ? (JSON.parse(current) as { fingerprints?: unknown }) : undefined;
            if (Array.isArray(m?.fingerprints)) earlier = m.fingerprints.filter((f): f is string => typeof f === "string");
          } catch {
            // An unreadable marker is replaced.
          }
          return `${JSON.stringify({ at: new Date().toISOString(), fingerprints: [...new Set([...earlier, ...oldFp])] })}\n`;
        }, "marker");
      }
    }
  }
  for (const e of ordered) {
    await putGatewayCredential(toolName, identityName, e.row, deps, () => e.content);
  }
}

/**
 * Direct-to-store adoption for pure HTTP OAuth flows (claude, codex, kimi): writes
 * credential contents straight into PostgreSQL without creating or touching any
 * scratch directory or file on pod disk. Preserves the replaced-login marker
 * check for rotated refresh tokens.
 */
export async function gatewayAdoptLoginContent(
  toolName: ToolConfig["toolName"],
  identityName: string,
  files: Record<string, string>,
  deps: GatewayRegistryDeps = {},
): Promise<AdoptResult> {
  if (toolName === "kimi") {
    const content = files["kimi-code.json"];
    if (!content) return failDirect("the sign-in produced no Kimi login");
    try {
      // Recheck the registry on approval. The user may have retired the identity while the code was pending.
      const current = await gatewayResolveLoginIdentity(toolName, identityName, deps);
      if (current.identityName !== identityName) return failDirect("the Kimi identity changed during sign-in");
      const [login] = loginFiles(toolName, identityName, current.configDir);
      if (!login) return failDirect("the Kimi login path is unavailable");
      await putGatewayCredential(toolName, identityName, login.row, deps, () => content);
      return { outcome: "adopted", message: "The gateway saved the Kimi login." };
    } catch {
      return failDirect("the Kimi identity or credential store is unavailable");
    }
  }
  if (!isMemberStoreTool(toolName)) {
    return failDirect(`direct store adoption is not supported for tool "${toolName}"`);
  }
  const loginFile = memberLoginFile(toolName);
  const allowed = new Set([...(toolName === "claude" ? [".claude.json"] : []), loginFile]);
  let entries: StorePushEntry[];
  try {
    const dir = memberDir(toolName, identityName);
    entries = [];
    for (const [name, content] of Object.entries(files)) {
      if (!allowed.has(name) || content.length === 0) continue;
      entries.push({
        row: rowPathOf(join(dir, name)),
        content,
        isLogin: name === loginFile,
      });
    }
  } catch (e) {
    return failDirect(e instanceof HttpError ? e.message : "the store row path could not be formed");
  }
  if (entries.length === 0 || !entries.some((e) => e.isLogin)) {
    return failDirect("the sign-in produced no login payload");
  }
  try {
    await pushLoginEntries(toolName, identityName, entries, deps);
  } catch (e) {
    return failDirect(e instanceof HttpError ? e.message : storeFailure(e).message);
  }
  return {
    outcome: "adopted",
    message: `${identityName} signed in; the gateway store holds the login`,
  };
}

/**
 * Hands a finished sign-in to the store. The files that exist are pushed (the login file last, so a row for it means the account
 * is complete); a missing login file is an error. For claude and codex a login that replaces another account's first writes the
 * replaced-login marker, so a host that still carries the old refresh token never puts it back (home-mirror.ts `isReplacedLogin`).
 */
export async function gatewayAdoptLogin(toolName: ToolConfig["toolName"], identityName: string, configDir: string, deps: GatewayRegistryDeps = {}): Promise<AdoptResult> {
  let files: Array<{ abs: string; row: string }>;
  try {
    files = loginFiles(toolName, identityName, configDir);
  } catch (e) {
    return fail(e instanceof HttpError ? e.message : "the store row path could not be formed");
  }
  // The scratch files go in every case: after a push the store is the only copy, and after a failed push no credential stays on the pod.
  const stuck = new Set<string>();
  const sweep = async (): Promise<void> => {
    for (const f of files) await rm(f.abs, { force: true }).catch(() => stuck.add(f.abs));
  };
  try {
    return await adoptFromScratch(toolName, identityName, files, deps, sweep, stuck);
  } finally {
    await sweep();
  }
}

async function adoptFromScratch(
  toolName: ToolConfig["toolName"],
  identityName: string,
  files: Array<{ abs: string; row: string }>,
  deps: GatewayRegistryDeps,
  sweep: () => Promise<void>,
  stuck: Set<string>,
): Promise<AdoptResult> {
  const entries: StorePushEntry[] = [];
  const loginFile = isMemberStoreTool(toolName) ? memberLoginFile(toolName) : undefined;
  for (const f of files) {
    const text = await Bun.file(f.abs).text().catch(() => undefined);
    if (text !== undefined && text.length > 0) {
      entries.push({
        row: f.row,
        content: text,
        isLogin: loginFile !== undefined && f.abs.endsWith(loginFile),
      });
    }
  }
  if (entries.length === 0) return fail("the sign-in left no login file in its folder");
  try {
    await pushLoginEntries(toolName, identityName, entries, deps);
  } catch (e) {
    return fail(e instanceof HttpError ? e.message : storeFailure(e).message);
  }
  // The store holds the login: the scratch copy goes, so nothing but the database keeps it.
  await sweep();
  return {
    outcome: "adopted",
    message: `${identityName} signed in; the gateway store holds the login${stuck.size > 0 ? ` (${stuck.size} scratch file${stuck.size === 1 ? "" : "s"} could not be removed from the console's disk)` : ""}`,
  };
}
