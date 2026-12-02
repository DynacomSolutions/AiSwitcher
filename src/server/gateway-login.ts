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
 * the login leaves the files where they are and the flow ends with an "error" outcome: nothing is reported as saved that only the
 * pod's disk holds.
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

const fail = (why: string): AdoptResult => ({ outcome: "error", message: `signed in, but the gateway store did not take the new login: ${why}. The login is still in the console's scratch folder, so the sign-in can be repeated` });

/** The credential files of a finished sign-in: `[absolute path in the folder, store row path]`. */
function loginFiles(toolName: ToolConfig["toolName"], identityName: string, configDir: string): Array<{ abs: string; row: string }> {
  const home = homedir();
  const rowOf = (abs: string): string => {
    const rel = relative(home, abs);
    if (rel === "" || rel.startsWith("..") || rel.startsWith(sep)) throw new HttpError(500, "the identity folder is outside this console's home, so its store row path cannot be formed");
    return rel.split(sep).join("/");
  };
  if (isMemberStoreTool(toolName)) {
    const dir = memberDir(toolName, identityName);
    const files = [...(toolName === "claude" ? [".claude.json"] : []), memberLoginFile(toolName)];
    return files.map((f) => ({ abs: join(configDir, f), row: rowOf(join(dir, f)) }));
  }
  return credentialPathsForTool(toolName, configDir).map((abs) => ({ abs, row: rowOf(abs) }));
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
  const contents = new Map<string, string>();
  for (const f of files) {
    const text = await Bun.file(f.abs).text().catch(() => undefined);
    if (text !== undefined && text.length > 0) contents.set(f.abs, text);
  }
  const present = files.filter((f) => contents.has(f.abs));
  if (present.length === 0) return fail("the sign-in left no login file in its folder");
  // The login file goes last.
  const login = isMemberStoreTool(toolName) ? present.find((f) => f.abs.endsWith(memberLoginFile(toolName))) : undefined;
  const ordered = login ? [...present.filter((f) => f !== login), login] : present;
  try {
    if (login) {
      // The marker goes first, so the guard is in the store before the new login lands.
      const old = await readGatewayRow(login.row, deps);
      const next = contents.get(login.abs)!;
      if (old !== undefined) {
        const oldFp = refreshFingerprints(old);
        const nextFp = new Set(refreshFingerprints(next));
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
    for (const f of ordered) await putGatewayCredential(toolName, identityName, f.row, deps, () => contents.get(f.abs)!);
  } catch (e) {
    return fail(e instanceof HttpError ? e.message : storeFailure(e).message);
  }
  // The store holds the login: the scratch copy goes, so nothing but the database keeps it.
  const stuck: string[] = [];
  for (const f of present) await rm(f.abs, { force: true }).catch(() => stuck.push(f.abs));
  return {
    outcome: "adopted",
    message: `${identityName} signed in; the gateway store holds the login${stuck.length > 0 ? ` (${stuck.length} scratch file${stuck.length === 1 ? "" : "s"} could not be removed from the console's disk)` : ""}`,
  };
}
