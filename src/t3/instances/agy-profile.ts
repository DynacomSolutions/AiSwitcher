import { access, chmod, constants, link, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import type { Stats } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
  AGY_GATEWAY_AUTH_TYPE, AGY_PLACEHOLDER_EMAIL, AGY_PLACEHOLDER_REFRESH, LOGIN_FILE,
  agyLoginDirs, agyLoginFilePath, agySettingsPath, cleanLegacyAgyEnv, isAgyAppToken, legacyGeminiDir, legacyGeminiEnvPath, type AgyForm,
} from "./agy.ts";

type Json = Record<string, unknown>;
const object = (value: unknown): Json | undefined => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

async function info(path: string): Promise<Stats | undefined> {
  return lstat(path).catch((error: unknown) => {
    if (missing(error)) return undefined;
    throw error;
  });
}

interface ProfileFile {
  path: string;
  stat?: Stats;
  text?: string;
}

async function readProfileFile(path: string): Promise<ProfileFile> {
  try {
    const stat = await info(path);
    if (!stat) return { path };
    if (stat.isFile()) {
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(path));
      return { path, stat, text };
    }
  } catch {
    // Do not expose file contents or follow an unexpected link.
  }
  throw new Error(`Gemini profile ${basename(path)} must be a readable regular file`);
}

function json(text: string | undefined): Json | undefined {
  try {
    return text === undefined ? undefined : object(JSON.parse(text));
  } catch {
    return undefined;
  }
}

interface ProfileEdit {
  file: ProfileFile;
  text?: string;
  mode?: number;
}

export interface AgyProfile {
  settings: ProfileFile;
  config?: Json;
  auth?: Json;
  placeholder: ProfileFile;
  login: "none" | "placeholder" | "google" | "unknown";
  /** A marker and the exact identity fields of the AIS or runtime writer. */
  ownedPlaceholder: boolean;
  otherLogin: boolean;
  legacy?: ProfileEdit;
  problems: string[];
}

async function directoryExists(path: string): Promise<boolean> {
  try {
    const stat = await info(path);
    if (!stat) return false;
    if (stat.isDirectory()) {
      await access(path, constants.R_OK | constants.W_OK | constants.X_OK);
      return true;
    }
  } catch {
    // A mount, path or permissions problem must stay visible.
  }
  throw new Error(`Gemini profile directory ${basename(path)} is not usable`);
}

export async function readAgyLegacyEnv(folder: string, url: string): Promise<ProfileEdit | undefined> {
  if (!await directoryExists(folder) || !await directoryExists(legacyGeminiDir(folder))) return undefined;
  const file = await readProfileFile(legacyGeminiEnvPath(folder));
  if (file.text === undefined) return undefined;
  const cleaned = cleanLegacyAgyEnv(file.text, url);
  if (cleaned.incomplete) throw new Error("Gemini legacy environment migration is incomplete: cannot identify the complete AIS block");
  if (cleaned.text === file.text) return undefined;
  return cleaned.text === "" ? { file } : { file, text: cleaned.text, mode: file.stat!.mode & 0o777 };
}

async function requireCreatableDirectory(path: string): Promise<void> {
  let parent = dirname(path);
  try {
    for (;;) {
      const found = await stat(parent).catch((error: unknown) => {
        if (missing(error)) return undefined;
        throw error;
      });
      if (found) {
        if (!found.isDirectory()) throw new Error();
        await access(parent, constants.W_OK | constants.X_OK);
        return;
      }
      const next = dirname(parent);
      if (next === parent) throw new Error();
      parent = next;
    }
  } catch {
    throw new Error(`Gemini profile directory ${basename(path)} cannot be created in its parent`);
  }
}

export async function readAgyProfile(folder: string, url: string, form: AgyForm): Promise<AgyProfile> {
  let otherLogin = false;
  const placeholderPath = agyLoginFilePath(folder);
  if (await directoryExists(folder)) {
    for (const dir of agyLoginDirs(folder)) {
      if (!await directoryExists(dir)) continue;
      const names = await readdir(dir).catch(() => { throw new Error(`Gemini profile directory ${basename(dir)} is not readable`); });
      otherLogin ||= names.some((name) => LOGIN_FILE.test(name) && join(dir, name) !== placeholderPath);
    }
  }
  const requiredDir = form === "google" ? dirname(placeholderPath) : dirname(agySettingsPath(folder));
  if (!await directoryExists(requiredDir)) await requireCreatableDirectory(requiredDir);
  const placeholder = await readProfileFile(placeholderPath);
  const data = json(placeholder.text);
  const token = object(data?.token);
  const accessToken = typeof token?.access_token === "string" ? token.access_token : "";
  const refreshToken = typeof token?.refresh_token === "string" ? token.refresh_token : "";
  const isPlaceholder = isAgyAppToken(accessToken) && refreshToken === AGY_PLACEHOLDER_REFRESH;
  const expectedFields = ["auth_method", "id_token_email", "token"];
  const tokenFields = ["access_token", "expiry", "expires_in", "refresh_token", "token_type"];
  const ownedPlaceholder = isPlaceholder
    && data?.auth_method === "consumer" && data.id_token_email === AGY_PLACEHOLDER_EMAIL
    && Object.keys(data).every((key) => expectedFields.includes(key))
    && Object.keys(token!).every((key) => tokenFields.includes(key));
  const login = placeholder.text === undefined ? "none" : isPlaceholder ? "placeholder"
    : accessToken.startsWith("ya29.") || refreshToken.startsWith("1//") ? "google" : "unknown";
  const settings = await readProfileFile(agySettingsPath(folder));
  const config = json(settings.text);
  const auth = object(config?.auth);
  const problems = settings.text !== undefined && (!config || (config.auth !== undefined && !auth))
    ? ["Gemini profile settings must contain a JSON object with an auth object"] : [];
  const legacy = await readAgyLegacyEnv(folder, url);
  return { settings, ...(config ? { config } : {}), ...(auth ? { auth } : {}), placeholder, login, otherLogin, ownedPlaceholder,
    ...(legacy ? { legacy } : {}), problems };
}

/** Apply only known changes to the profile view before checking the candidate. */
export function planAgyProfile(profile: AgyProfile, form: AgyForm): { profile: AgyProfile; edits: ProfileEdit[] } {
  const edits = profile.legacy ? [profile.legacy] : [];
  const { legacy: _legacy, ...desired } = profile;
  if (form === "gateway" && profile.ownedPlaceholder) {
    edits.push({ file: profile.placeholder });
    desired.login = "none";
  }

  const config = { ...profile.config };
  const auth = { ...profile.auth };
  if (form === "gateway") {
    if (auth.type !== AGY_GATEWAY_AUTH_TYPE || (profile.settings.stat!.mode & 0o777) !== 0o600) {
      auth.type = AGY_GATEWAY_AUTH_TYPE;
      edits.push({ file: profile.settings, text: `${JSON.stringify({ ...config, auth }, null, 2)}\n`, mode: 0o600 });
    }
    desired.auth = auth;
  } else if (auth.type === AGY_GATEWAY_AUTH_TYPE) {
    delete auth.type;
    if (Object.keys(auth).length > 0) config.auth = auth;
    else delete config.auth;
    edits.push(Object.keys(config).length > 0
      ? { file: profile.settings, text: `${JSON.stringify(config, null, 2)}\n`, mode: 0o600 }
      : { file: profile.settings });
    desired.auth = auth;
  }
  return { profile: desired, edits };
}

export function agyProfileReasons(profile: AgyProfile, form: AgyForm): string[] {
  const reasons = [...profile.problems];
  if (profile.legacy) reasons.push("Gemini legacy environment still contains the AIS block");
  if (form === "gateway") {
    if (profile.auth?.type !== AGY_GATEWAY_AUTH_TYPE) reasons.push("profile auth type must be gateway");
    if (profile.otherLogin || profile.login !== "none") reasons.push("a login file exists (the gateway form holds none)");
  } else {
    if (profile.otherLogin) reasons.push("another Google login file (oauth or credentials) exists");
    if (profile.login === "google") reasons.push("the login file holds a Google token");
    if (profile.login === "unknown") reasons.push("the login file is not the gateway placeholder");
    if (profile.auth?.type === AGY_GATEWAY_AUTH_TYPE) reasons.push("antigravity-acp/settings.json selects the gateway auth type");
  }
  return reasons;
}

export interface AgyProfileTransaction {
  finish(): Promise<void>;
  rollback(): Promise<void>;
}

function sameFile(before: Stats | undefined, after: Stats | undefined): boolean {
  return before?.ino === after?.ino && before?.dev === after?.dev && before?.size === after?.size && before?.mtimeMs === after?.mtimeMs;
}

/** Stage all writes before touching the original files. Keep backups until T3 settings are published. */
export async function stageAgyProfile(edits: ProfileEdit[]): Promise<AgyProfileTransaction> {
  const staged: { edit: ProfileEdit; dir: string; applied: boolean; next?: Stats }[] = [];
  const finish = async () => {
    for (const item of staged) await rm(item.dir, { recursive: true, force: true });
  };
  const rollback = async () => {
    for (const item of [...staged].reverse()) {
      if (!item.applied) continue;
      const path = item.edit.file.path;
      if (!sameFile(item.next, await info(path))) throw new Error("Gemini profile changed before rollback");
      if (item.edit.file.stat) await rename(join(item.dir, "previous"), path);
      else await unlink(path);
    }
    await finish();
  };
  try {
    for (const edit of edits) {
      const parent = dirname(edit.file.path);
      await mkdir(parent, { recursive: true });
      const dir = await mkdtemp(join(parent, ".ais-gemini-"));
      const item: typeof staged[number] = { edit, dir, applied: false };
      staged.push(item);
      const before = edit.file.stat;
      const current = await info(edit.file.path);
      if (!sameFile(before, current) || before?.ctimeMs !== current?.ctimeMs) throw new Error("Gemini profile changed during sync");
      if (before) await link(edit.file.path, join(dir, "previous"));
      if (edit.text !== undefined) {
        const file = join(dir, "next");
        const mode = edit.mode ?? 0o600;
        await writeFile(file, edit.text, { mode, flag: "wx" });
        await chmod(file, mode);
        item.next = await lstat(file);
      }
    }
    for (const item of staged) {
      if (!sameFile(item.edit.file.stat, await info(item.edit.file.path))) throw new Error("Gemini profile changed during sync");
      if (item.edit.text === undefined) await unlink(item.edit.file.path);
      else await rename(join(item.dir, "next"), item.edit.file.path);
      item.applied = true;
    }
  } catch {
    await rollback().catch(() => { throw new Error("Gemini profile rollback needs attention"); });
    throw new Error("Gemini profile changes could not be completed");
  }
  return { finish, rollback };
}
