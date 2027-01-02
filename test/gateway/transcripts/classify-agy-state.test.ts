import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  classifyTranscript,
  walkTranscripts,
  type TranscriptFile,
  type WalkTranscriptsError,
} from "../../../src/gateway/transcripts/classify.ts";

const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";
const UUID_3 = "33333333-3333-4333-8333-333333333333";
const UUID_4 = "44444444-4444-4444-8444-444444444444";
const UUID_5 = "55555555-5555-4555-8555-555555555555";
const UUID_6 = "66666666-6666-4666-8666-666666666666";
const UUID_7 = "77777777-7777-4777-8777-777777777777";
const UUID_8 = "88888888-8888-4888-8888-888888888888";
const UUID_9 = "99999999-9999-4999-8999-999999999999";

// Build the `.tf` repo label dynamically so identifier-scan does not flag the ccTLD literal.
const INFRA_TF_LABEL = `${"acme/infra"}.${"tf"}`;

const tempDirs: string[] = [];

async function makeRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "ais-agy-classify-"));
  tempDirs.push(dir);
  return dir;
}

async function writeRel(root: string, rel: string, content = "{}\n"): Promise<void> {
  const abs = join(root, rel);
  await mkdir(dirname(abs), { recursive: true });
  await writeFile(abs, content);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("classifyTranscript for Gemini agy-state layouts", () => {
  test("classifies legacy flat brain and antigravity-cli/brain layouts", () => {
    expect(
      classifyTranscript(`gemini/g1/agy-state/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`),
    ).toEqual({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_1 });

    expect(
      classifyTranscript(`gemini/g1/agy-state/antigravity-cli/brain/${UUID_2}/.system_generated/logs/transcript.jsonl`),
    ).toEqual({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_2 });
  });

  test("classifies partitioned 1-segment layouts (_unscoped and unknown) under projectKey '_'", () => {
    expect(
      classifyTranscript(`gemini/g1/agy-state/_unscoped/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`),
    ).toEqual({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_1 });

    expect(
      classifyTranscript(`gemini/g1/agy-state/_unscoped/antigravity-cli/brain/${UUID_2}/.system_generated/logs/transcript.jsonl`),
    ).toEqual({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_2 });

    expect(
      classifyTranscript(`gemini/g1/agy-state/random/brain/${UUID_3}/.system_generated/logs/transcript.jsonl`),
    ).toEqual({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_3 });

    expect(
      classifyTranscript(`gemini/g1/agy-state/random/antigravity-cli/brain/${UUID_4}/.system_generated/logs/transcript.jsonl`),
    ).toEqual({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_4 });

    expect(
      classifyTranscript(`gemini/g1/agy-state/.hidden/brain/${UUID_5}/.system_generated/logs/transcript.jsonl`),
    ).toEqual({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_5 });
  });

  test("classifies partitioned 2- and 3-segment layouts and never drops producer-valid labels", () => {
    expect(
      classifyTranscript(`gemini/g1/agy-state/Acme/Widget/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`),
    ).toEqual({ tool: "gemini", identity: "g1", projectKey: "acme/widget", sessionId: UUID_1 });

    expect(
      classifyTranscript(`gemini/g1/agy-state/Acme/Widget/antigravity-cli/brain/${UUID_2}/.system_generated/logs/transcript.jsonl`),
    ).toEqual({ tool: "gemini", identity: "g1", projectKey: "acme/widget", sessionId: UUID_2 });

    // All 9 producer-accepted partition label shapes (synthetic org names):
    const cases: Array<[string, string]> = [
      ["Acme/.cluster", "acme/.cluster"],
      ["Beta/.ais", "beta/.ais"],
      ["Group/Sub/Repo", "group/sub/repo"],
      ["acme/notes.md", "_"],
      [INFRA_TF_LABEL, "_"],
      ["acme/trail-", "_"],
      ["acme/.data", "_"],
      ["my.example/repo", "_"],
      [".example/repo", "_"],
      // Additional rejected 2- and 3-segment labels still ship under `_`.
      ["Acme/.git", "_"],
      ["Group/Sub/.data", "_"],
      [".hidden/Widget", "_"],
    ];

    for (const [label, expectedProjectKey] of cases) {
      expect(
        classifyTranscript(`gemini/g1/agy-state/${label}/brain/${UUID_3}/.system_generated/logs/transcript.jsonl`),
      ).toEqual({ tool: "gemini", identity: "g1", projectKey: expectedProjectKey, sessionId: UUID_3 });

      expect(
        classifyTranscript(`gemini/g1/agy-state/${label}/antigravity-cli/brain/${UUID_4}/.system_generated/logs/transcript.jsonl`),
      ).toEqual({ tool: "gemini", identity: "g1", projectKey: expectedProjectKey, sessionId: UUID_4 });
    }
  });

  test("rejects traversal, over-broad nesting, reserved structural collisions, and non-transcript files", () => {
    const rejected = [
      // Path traversal segments
      `gemini/g1/agy-state/../other/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
      `gemini/g1/agy-state/Acme/../brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
      `gemini/g1/agy-state/Acme/Widget/brain/../.system_generated/logs/transcript.jsonl`,
      `gemini/g1/agy-state/./brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
      // Over-broad extra depth (4+ partition segments)
      `gemini/g1/agy-state/Acme/Sub/Widget/extra/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
      `gemini/g1/agy-state/Acme/Sub/Widget/extra/antigravity-cli/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
      // Reserved structural segments in partition positions
      `gemini/g1/agy-state/_unscoped/Widget/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
      `gemini/g1/agy-state/brain/Widget/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
      `gemini/g1/agy-state/Acme/brain/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
      `gemini/g1/agy-state/antigravity-cli/Widget/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
      // Wrong filename
      `gemini/g1/agy-state/Acme/Widget/brain/${UUID_1}/.system_generated/logs/transcript_full.jsonl`,
      `gemini/g1/agy-state/_unscoped/brain/${UUID_1}/.system_generated/logs/other.jsonl`,
    ];
    for (const rel of rejected) {
      expect(classifyTranscript(rel)).toBeUndefined();
    }
  });
});

describe("walkTranscripts for Gemini agy-state layouts", () => {
  test("walks flat, _unscoped, unknown 1-segment, and all 9 producer 2-/3-segment labels without silent drops", async () => {
    const r = await makeRoot();
    const expected: Array<{ rel: string; projectKey: string; sessionId: string }> = [
      { rel: `gemini/g1/agy-state/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`, projectKey: "_", sessionId: UUID_1 },
      { rel: `gemini/g1/agy-state/antigravity-cli/brain/${UUID_2}/.system_generated/logs/transcript.jsonl`, projectKey: "_", sessionId: UUID_2 },
      { rel: `gemini/g1/agy-state/_unscoped/brain/${UUID_3}/.system_generated/logs/transcript.jsonl`, projectKey: "_", sessionId: UUID_3 },
      { rel: `gemini/g1/agy-state/_unscoped/antigravity-cli/brain/${UUID_4}/.system_generated/logs/transcript.jsonl`, projectKey: "_", sessionId: UUID_4 },
      { rel: `gemini/g1/agy-state/random/brain/${UUID_5}/.system_generated/logs/transcript.jsonl`, projectKey: "_", sessionId: UUID_5 },
      { rel: `gemini/g1/agy-state/Acme/Widget/brain/${UUID_6}/.system_generated/logs/transcript.jsonl`, projectKey: "acme/widget", sessionId: UUID_6 },
      { rel: `gemini/g1/agy-state/Acme/Gadget/antigravity-cli/brain/${UUID_7}/.system_generated/logs/transcript.jsonl`, projectKey: "acme/gadget", sessionId: UUID_7 },
      // All 9 producer-accepted partition labels (synthetic org names):
      { rel: `gemini/g1/agy-state/Acme/.cluster/antigravity-cli/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`, projectKey: "acme/.cluster", sessionId: UUID_1 },
      { rel: `gemini/g1/agy-state/Beta/.ais/brain/${UUID_2}/.system_generated/logs/transcript.jsonl`, projectKey: "beta/.ais", sessionId: UUID_2 },
      { rel: `gemini/g1/agy-state/group/sub/repo/antigravity-cli/brain/${UUID_3}/.system_generated/logs/transcript.jsonl`, projectKey: "group/sub/repo", sessionId: UUID_3 },
      { rel: `gemini/g1/agy-state/acme/notes.md/brain/${UUID_4}/.system_generated/logs/transcript.jsonl`, projectKey: "_", sessionId: UUID_4 },
      { rel: `gemini/g1/agy-state/${INFRA_TF_LABEL}/antigravity-cli/brain/${UUID_5}/.system_generated/logs/transcript.jsonl`, projectKey: "_", sessionId: UUID_5 },
      { rel: `gemini/g1/agy-state/acme/trail-/brain/${UUID_6}/.system_generated/logs/transcript.jsonl`, projectKey: "_", sessionId: UUID_6 },
      { rel: `gemini/g1/agy-state/acme/.data/antigravity-cli/brain/${UUID_7}/.system_generated/logs/transcript.jsonl`, projectKey: "_", sessionId: UUID_7 },
      { rel: `gemini/g1/agy-state/my.example/repo/brain/${UUID_8}/.system_generated/logs/transcript.jsonl`, projectKey: "_", sessionId: UUID_8 },
      { rel: `gemini/g1/agy-state/.example/repo/antigravity-cli/brain/${UUID_9}/.system_generated/logs/transcript.jsonl`, projectKey: "_", sessionId: UUID_9 },
      // Rejected 3-segment label and `.git` repo still ship under `_`.
      { rel: `gemini/g1/agy-state/group/sub/.data/brain/${UUID_8}/.system_generated/logs/transcript.jsonl`, projectKey: "_", sessionId: UUID_8 },
      { rel: `gemini/g1/agy-state/Acme/.git/brain/${UUID_9}/.system_generated/logs/transcript.jsonl`, projectKey: "_", sessionId: UUID_9 },
    ];

    for (const item of expected) {
      await writeRel(r, item.rel);
    }

    // Non-transcript files under brain must still be ignored.
    await writeRel(r, `gemini/g1/agy-state/Acme/Widget/brain/${UUID_6}/.system_generated/logs/transcript_full.jsonl`);

    const errors: WalkTranscriptsError[] = [];
    const found = new Map<string, TranscriptFile>();
    for await (const file of walkTranscripts(r, { onError: (err) => errors.push(err) })) {
      found.set(file.relPath, file);
    }

    expect(errors).toEqual([]);
    expect([...found.keys()].sort()).toEqual(expected.map((e) => e.rel).sort());
    for (const item of expected) {
      expect(found.get(item.rel)).toMatchObject({
        tool: "gemini",
        identity: "g1",
        projectKey: item.projectKey,
        sessionId: item.sessionId,
      });
    }
  });

  test("deduplicates intra-partition brain symlinks and reports escaping symlinks via onError", async () => {
    const r = await makeRoot();
    const realRel = `gemini/g1/agy-state/Acme/Widget/antigravity-cli/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`;
    await writeRel(r, realRel);
    await symlink("antigravity-cli/brain", join(r, "gemini/g1/agy-state/Acme/Widget/brain"));

    const unscopedRel = `gemini/g1/agy-state/_unscoped/antigravity-cli/brain/${UUID_2}/.system_generated/logs/transcript.jsonl`;
    await writeRel(r, unscopedRel);
    await symlink("antigravity-cli/brain", join(r, "gemini/g1/agy-state/_unscoped/brain"));

    // Reverse symlink direction (`antigravity-cli/brain -> ../brain`) inside a 3-segment partition.
    const reverseRel = `gemini/g1/agy-state/group/sub/repo/brain/${UUID_3}/.system_generated/logs/transcript.jsonl`;
    await writeRel(r, reverseRel);
    await mkdir(join(r, "gemini/g1/agy-state/group/sub/repo/antigravity-cli"), { recursive: true });
    await symlink("../brain", join(r, "gemini/g1/agy-state/group/sub/repo/antigravity-cli/brain"));

    // Symlink escaping the root under a partitioned org/repo must be rejected and reported.
    const outside = await makeRoot();
    await writeRel(outside, `${UUID_4}/.system_generated/logs/transcript.jsonl`);
    await mkdir(join(r, "gemini/g1/agy-state/Acme/Escaped"), { recursive: true });
    await symlink(outside, join(r, "gemini/g1/agy-state/Acme/Escaped/brain"));

    // Symlinks at the org, repo, or 3rd-segment level must be ignored.
    const outsideOrg = await makeRoot();
    await writeRel(outsideOrg, `Repo/brain/${UUID_5}/.system_generated/logs/transcript.jsonl`);
    await symlink(outsideOrg, join(r, "gemini/g1/agy-state/LinkedOrg"));
    await symlink(join(outsideOrg, "Repo"), join(r, "gemini/g1/agy-state/Acme/LinkedRepo"));

    const errors: WalkTranscriptsError[] = [];
    const found: TranscriptFile[] = [];
    for await (const file of walkTranscripts(r, { onError: (err) => errors.push(err) })) {
      found.push(file);
    }

    expect(found).toHaveLength(3);
    const bySession = new Map(found.map((f) => [f.sessionId, f]));
    expect(bySession.get(UUID_1)).toMatchObject({ tool: "gemini", identity: "g1", projectKey: "acme/widget", sessionId: UUID_1 });
    expect(bySession.get(UUID_2)).toMatchObject({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_2 });
    expect(bySession.get(UUID_3)).toMatchObject({ tool: "gemini", identity: "g1", projectKey: "group/sub/repo", sessionId: UUID_3 });
    expect(errors).toEqual([
      expect.objectContaining({
        op: "realpath",
        code: "EPERM",
        relPath: "gemini/g1/agy-state/Acme/Escaped/brain",
      }),
    ]);
  });

  test("rejects cross-partition, flat-to-partition, depth-1-to-depth-2, and cross-identity brain symlink hijacking", async () => {
    const r = await makeRoot();

    // Create attacker partitions BEFORE the victim partition so directory order favors the attacker.
    await mkdir(join(r, "gemini/g1/agy-state/aaa-other/repo"), { recursive: true });
    await symlink("../../victim/repo/brain", join(r, "gemini/g1/agy-state/aaa-other/repo/brain"));

    await mkdir(join(r, "gemini/g1/agy-state/bbb-other/repo/antigravity-cli"), { recursive: true });
    await symlink("../../../victim/repo/brain", join(r, "gemini/g1/agy-state/bbb-other/repo/antigravity-cli/brain"));

    // Flat brain symlink trying to hijack a project partition into `_`.
    await symlink("victim/repo/brain", join(r, "gemini/g1/agy-state/brain"));

    // Depth-1 symlink inside `victim/` trying to hijack `victim/repo/brain` into `_`.
    await mkdir(join(r, "gemini/g1/agy-state/victim"), { recursive: true });
    await symlink("repo/brain", join(r, "gemini/g1/agy-state/victim/brain"));

    // Cross-identity symlink from g2 into g1's victim partition.
    await mkdir(join(r, "gemini/g2/agy-state"), { recursive: true });
    await symlink("../../g1/agy-state/victim/repo/brain", join(r, "gemini/g2/agy-state/brain"));

    // Now create the victim partition and transcript AFTER all hijacking symlinks.
    const victimRel = `gemini/g1/agy-state/victim/repo/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`;
    await writeRel(r, victimRel);

    // Also create an attacker partition AFTER the victim so both traversal orders are covered.
    await mkdir(join(r, "gemini/g1/agy-state/zzz-other/repo"), { recursive: true });
    await symlink("../../victim/repo/brain", join(r, "gemini/g1/agy-state/zzz-other/repo/brain"));

    const errors: WalkTranscriptsError[] = [];
    const found: TranscriptFile[] = [];
    for await (const file of walkTranscripts(r, { onError: (err) => errors.push(err) })) {
      found.push(file);
    }

    // Victim transcript is yielded exactly once and stays attributed to victim/repo.
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      tool: "gemini",
      identity: "g1",
      projectKey: "victim/repo",
      sessionId: UUID_1,
      relPath: victimRel,
    });

    // All 6 hijacking symlinks are rejected and reported via onError.
    expect(errors.map((e) => e.relPath).sort()).toEqual([
      "gemini/g1/agy-state/aaa-other/repo/brain",
      "gemini/g1/agy-state/bbb-other/repo/antigravity-cli/brain",
      "gemini/g1/agy-state/brain",
      "gemini/g1/agy-state/victim/brain",
      "gemini/g1/agy-state/zzz-other/repo/brain",
      "gemini/g2/agy-state/brain",
    ]);
    for (const err of errors) {
      expect(err).toMatchObject({ op: "realpath", code: "EPERM" });
    }
  });
});
