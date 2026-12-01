// Decides whether release.yml starts a release for one event.
//
// - workflow_dispatch: the caller names the tag, draft and prerelease flags. They pass through
//   unchanged. This is the manual path and it never changes.
// - push to main that changes package.json: the release starts by itself when the version is a
//   new stable version (vX.Y.Z), it went up, `v<version>` has no tag and no release, and the
//   commit is on main. Anything else stops the run with a reason and no error.
// The automatic release is never a draft and never a prerelease, like a manual run with the defaults.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const STABLE = /^(\d+)\.(\d+)\.(\d+)$/;
const LOOSE = /^(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const ZERO_SHA = /^0+$/;

export type ReleasePlanInput = {
  /** github.event_name. */
  event: string;
  /** workflow_dispatch inputs. */
  inputTag: string;
  inputDraft: boolean;
  inputPrerelease: boolean;
  /** package.json version at the pushed commit. */
  version: string;
  /** package.json version at the commit before the push, or "" when it cannot be read. */
  previousVersion: string;
  tagExists: boolean;
  releaseExists: boolean;
  /** The pushed commit is an ancestor of origin/main. */
  onMain: boolean;
};

export type ReleasePlan = { release: boolean; tag: string; draft: boolean; prerelease: boolean; reason: string };

const stop = (reason: string): ReleasePlan => ({ release: false, tag: "", draft: false, prerelease: false, reason });

function triple(version: string): [number, number, number] | null {
  const m = LOOSE.exec(version);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** 1 when a is newer than b, -1 when older, 0 when the three numbers are equal. */
function compare(a: [number, number, number], b: [number, number, number]): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  return 0;
}

export function planRelease(input: ReleasePlanInput): ReleasePlan {
  if (input.event === "workflow_dispatch") {
    if (!input.inputTag) throw new Error("A manual release needs a tag.");
    return { release: true, tag: input.inputTag, draft: input.inputDraft, prerelease: input.inputPrerelease, reason: `Manual release ${input.inputTag}.` };
  }
  if (input.event !== "push") throw new Error(`Unsupported event "${input.event}".`);

  const { version, previousVersion } = input;
  if (!STABLE.test(version)) return stop(`Version "${version}" is not a stable X.Y.Z version: no automatic release.`);
  if (!previousVersion) return stop("The version before this push is unreadable: no automatic release.");
  if (version === previousVersion) return stop(`Version ${version} did not change: no automatic release.`);
  const now = triple(version);
  const before = triple(previousVersion);
  if (!now || !before) return stop(`Version "${previousVersion}" before this push is not a version: no automatic release.`);
  const order = compare(now, before);
  const fromPrerelease = previousVersion.includes("-");
  if (order < 0 || (order === 0 && !fromPrerelease)) return stop(`Version ${version} is not newer than ${previousVersion}: no automatic release.`);
  const tag = `v${version}`;
  if (input.tagExists) return stop(`Tag ${tag} already exists: no automatic release.`);
  if (input.releaseExists) return stop(`Release ${tag} already exists: no automatic release.`);
  if (!input.onMain) return stop("The commit is not on main: no automatic release.");
  return { release: true, tag, draft: false, prerelease: false, reason: `Version ${previousVersion} to ${version} on main: release ${tag}.` };
}

function git(...args: string[]): { ok: boolean; out: string } {
  const result = spawnSync("git", args, { encoding: "utf8" });
  return { ok: result.status === 0, out: (result.stdout ?? "").trim() };
}

function versionAt(commit: string): string {
  const shown = git("show", `${commit}:package.json`);
  if (!shown.ok) return "";
  try {
    const parsed = JSON.parse(shown.out) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : "";
  } catch {
    return "";
  }
}

async function releaseExists(tag: string, env: NodeJS.ProcessEnv): Promise<boolean> {
  const response = await fetch(`${env.GITHUB_API_URL ?? "https://api.github.com"}/repos/${env.GITHUB_REPOSITORY}/releases/tags/${tag}`, {
    headers: { authorization: `Bearer ${env.GITHUB_TOKEN ?? ""}`, accept: "application/vnd.github+json" },
  });
  if (response.status === 200) return true;
  if (response.status === 404) return false;
  throw new Error(`Cannot read release ${tag}: HTTP ${response.status}.`);
}

async function fromEnvironment(env: NodeJS.ProcessEnv): Promise<ReleasePlan> {
  const event = env.EVENT_NAME ?? "";
  if (event !== "push") {
    return planRelease({ event, inputTag: env.INPUT_TAG ?? "", inputDraft: env.INPUT_DRAFT === "true", inputPrerelease: env.INPUT_PRERELEASE === "true", version: "", previousVersion: "", tagExists: false, releaseExists: false, onMain: false });
  }
  const sha = env.SHA ?? "";
  const before = env.BEFORE ?? "";
  const version = versionAt(sha);
  const previousVersion = before && !ZERO_SHA.test(before) ? versionAt(before) : "";
  const tag = `v${version}`;
  const tagExists = git("rev-parse", "--verify", "--quiet", `refs/tags/${tag}`).ok;
  const exists = STABLE.test(version) && !tagExists ? await releaseExists(tag, env) : false;
  const onMain = git("merge-base", "--is-ancestor", sha, "origin/main").ok;
  return planRelease({ event, inputTag: "", inputDraft: false, inputPrerelease: false, version, previousVersion, tagExists, releaseExists: exists, onMain });
}

if (import.meta.main) {
  const plan = await fromEnvironment(process.env);
  console.log(JSON.stringify(plan));
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `release=${plan.release}\ntag=${plan.tag}\ndraft=${plan.draft}\nprerelease=${plan.prerelease}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${plan.reason}\n`);
}
