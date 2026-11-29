// Decides what the AIS console image workflow does for one event (ais-console-image.yml).
//
// Tags in the registry (the package is ghcr.io/<owner>/ais-console):
// - `<full commit sha>`: immutable, one per built commit. Never overwritten.
// - `release`: the channel the cluster follows. It moves only for a stable release
//   (never for a prerelease or a draft) or an explicit manual promote.
// - `vX.Y.Z`: the release version. Set once, for the release commit.
// A pull request builds and scans but never pushes. A push to main pushes the sha
// tag only, so a broken main shows at once but nothing rolls the cluster.
import { appendFileSync } from "node:fs";

export const RELEASE_CHANNEL = "release";
const VERSION_TAG = /^v\d+\.\d+\.\d+$/;
const FULL_SHA = /^[a-f0-9]{40}$/;

export type PlanInput = {
  /** github.event_name (the caller's event when the workflow is called). */
  event: string;
  /** github.ref_type: "branch" or "tag". */
  refType: string;
  /** github.ref_name: the branch or tag name. */
  refName: string;
  /** github.sha: the commit that is built. */
  sha: string;
  /** github.event.release.tag_name, for a release event. */
  releaseTag: string;
  /** workflow_dispatch input: also move the release channel. */
  promote: boolean;
  /** github.event.release.prerelease, for a release event. */
  prerelease: boolean;
  /** github.event.release.draft, for a release event. */
  draft: boolean;
};

export type Plan = {
  /** Build and scan the image. */
  build: boolean;
  /** Push the tags after a clean scan. */
  push: boolean;
  /** Tags to push, in order. The sha tag is always first. */
  tags: string[];
  /** The tags include the release channel. The publish job serialises these runs. */
  movesRelease: boolean;
  /** An explicit manual promote: the only run that may skip the "not older" check of the channel. */
  manualPromote: boolean;
  reason: string;
};

export function planConsoleImage(input: PlanInput): Plan {
  const plan = decide(input);
  return {
    ...plan,
    movesRelease: plan.tags.includes(RELEASE_CHANNEL),
    manualPromote: input.event === "workflow_dispatch" && input.promote && plan.tags.includes(RELEASE_CHANNEL),
  };
}

function decide(input: PlanInput): Omit<Plan, "movesRelease" | "manualPromote"> {
  const { event, refType, refName, sha, releaseTag, promote, prerelease, draft } = input;
  if (!FULL_SHA.test(sha)) throw new Error(`The commit must be a full 40 character id, got "${sha}".`);
  const buildOnly = (reason: string): Omit<Plan, "movesRelease" | "manualPromote"> => ({ build: true, push: false, tags: [], reason });

  if (event === "pull_request") {
    if (promote) throw new Error("A pull request cannot promote.");
    return buildOnly("Pull request: build and scan only, no push.");
  }
  if (event === "push") {
    if (promote) throw new Error("A push cannot promote.");
    if (refType === "branch" && refName === "main") {
      return { build: true, push: true, tags: [sha], reason: "Push to main: publish the immutable sha tag. The release channel does not move." };
    }
    return buildOnly("Push to another ref: build and scan only.");
  }
  if (event === "release") {
    if (!VERSION_TAG.test(releaseTag)) {
      return { build: false, push: false, tags: [], reason: `Release "${releaseTag}" is not a CLI release (vX.Y.Z): no console image.` };
    }
    if (prerelease || draft) {
      return { build: true, push: true, tags: [sha], reason: `Release ${releaseTag} is a ${draft ? "draft" : "prerelease"}: publish the sha tag only. The release channel and the version tag do not move.` };
    }
    return { build: true, push: true, tags: [sha, RELEASE_CHANNEL, releaseTag], reason: `Release ${releaseTag}: publish the sha tag, the release channel and the version tag.` };
  }
  if (event === "workflow_dispatch") {
    if (refType === "tag") {
      const isVersion = VERSION_TAG.test(refName);
      if (promote && !isVersion) throw new Error(`Only a vX.Y.Z tag can promote, got "${refName}".`);
      if (!isVersion) return buildOnly(`Manual run on tag "${refName}": build and scan only.`);
      return promote
        ? { build: true, push: true, tags: [sha, RELEASE_CHANNEL, refName], reason: `Manual run on ${refName}: promote the release channel and the version tag.` }
        : { build: true, push: true, tags: [sha], reason: `Manual run on ${refName}: publish the sha tag only.` };
    }
    if (refName === "main") {
      return promote
        ? { build: true, push: true, tags: [sha, RELEASE_CHANNEL], reason: "Manual run on main: promote the release channel at once (urgent fix)." }
        : { build: true, push: true, tags: [sha], reason: "Manual run on main: publish the sha tag only." };
    }
    if (promote) throw new Error(`Only main or a vX.Y.Z tag can promote, got "${refName}".`);
    return buildOnly(`Manual run on branch "${refName}": build and scan only.`);
  }
  throw new Error(`Unsupported event "${event}".`);
}

if (import.meta.main) {
  const env = process.env;
  const plan = planConsoleImage({
    event: env.EVENT_NAME ?? "",
    refType: env.REF_TYPE ?? "",
    refName: env.REF_NAME ?? "",
    sha: env.SHA ?? "",
    releaseTag: env.RELEASE_TAG ?? "",
    promote: env.PROMOTE === "true",
    prerelease: env.PRERELEASE === "true",
    draft: env.DRAFT === "true",
  });
  console.log(JSON.stringify(plan));
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `build=${plan.build}\npush=${plan.push}\ntags=${plan.tags.join(" ")}\nmoves_release=${plan.movesRelease}\nmanual_promote=${plan.manualPromote}\n`);
  }
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, `${plan.reason}\n`);
}
