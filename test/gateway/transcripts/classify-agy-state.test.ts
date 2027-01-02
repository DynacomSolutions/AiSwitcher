import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { classifyTranscript, walkTranscripts, type TranscriptFile } from "../../../src/gateway/transcripts/classify.ts";

const UUID_1 = "11111111-1111-4111-8111-111111111111";
const UUID_2 = "22222222-2222-4222-8222-222222222222";
const UUID_3 = "33333333-3333-4333-8333-333333333333";
const UUID_4 = "44444444-4444-4444-8444-444444444444";
const UUID_5 = "55555555-5555-4555-8555-555555555555";
const UUID_6 = "66666666-6666-4666-8666-666666666666";
const UUID_7 = "77777777-7777-4777-8777-777777777777";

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

  test("classifies partitioned _unscoped layouts", () => {
    expect(
      classifyTranscript(`gemini/g1/agy-state/_unscoped/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`),
    ).toEqual({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_1 });

    expect(
      classifyTranscript(`gemini/g1/agy-state/_unscoped/antigravity-cli/brain/${UUID_2}/.system_generated/logs/transcript.jsonl`),
    ).toEqual({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_2 });
  });

  test("classifies partitioned <org>/<repo> layouts and derives normalised projectKey", () => {
    expect(
      classifyTranscript(`gemini/g1/agy-state/Acme/Widget/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`),
    ).toEqual({ tool: "gemini", identity: "g1", projectKey: "acme/widget", sessionId: UUID_1 });

    expect(
      classifyTranscript(`gemini/g1/agy-state/Acme/Widget/antigravity-cli/brain/${UUID_2}/.system_generated/logs/transcript.jsonl`),
    ).toEqual({ tool: "gemini", identity: "g1", projectKey: "acme/widget", sessionId: UUID_2 });

    // Dot-prefixed repositories such as `.dotfiles` are valid project labels.
    expect(
      classifyTranscript(`gemini/g1/agy-state/Acme/.dotfiles/antigravity-cli/brain/${UUID_3}/.system_generated/logs/transcript.jsonl`),
    ).toEqual({ tool: "gemini", identity: "g1", projectKey: "acme/.dotfiles", sessionId: UUID_3 });
  });

  test("rejects traversal, over-broad nesting, invalid segments, and non-transcript files", () => {
    const rejected = [
      // Path traversal segments
      `gemini/g1/agy-state/../other/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
      `gemini/g1/agy-state/Acme/../brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
      `gemini/g1/agy-state/Acme/Widget/brain/../.system_generated/logs/transcript.jsonl`,
      // Unknown single-segment partition (only _unscoped is allowed)
      `gemini/g1/agy-state/random/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
      `gemini/g1/agy-state/random/antigravity-cli/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
      // Over-broad extra depth
      `gemini/g1/agy-state/Acme/Sub/Widget/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
      `gemini/g1/agy-state/Acme/Widget/extra/antigravity-cli/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
      // Reserved or internal dot segments as org/repo
      `gemini/g1/agy-state/.hidden/Widget/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
      `gemini/g1/agy-state/Acme/.git/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`,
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
  test("walks flat, _unscoped, and <org>/<repo> layouts (both brain and antigravity-cli/brain)", async () => {
    const r = await makeRoot();
    const flatBrain = `gemini/g1/agy-state/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`;
    const flatCliBrain = `gemini/g1/agy-state/antigravity-cli/brain/${UUID_2}/.system_generated/logs/transcript.jsonl`;
    const unscopedBrain = `gemini/g1/agy-state/_unscoped/brain/${UUID_3}/.system_generated/logs/transcript.jsonl`;
    const unscopedCliBrain = `gemini/g1/agy-state/_unscoped/antigravity-cli/brain/${UUID_4}/.system_generated/logs/transcript.jsonl`;
    const projBrain = `gemini/g1/agy-state/Acme/Widget/brain/${UUID_5}/.system_generated/logs/transcript.jsonl`;
    const projCliBrain = `gemini/g1/agy-state/Acme/Gadget/antigravity-cli/brain/${UUID_6}/.system_generated/logs/transcript.jsonl`;
    const dotRepoCliBrain = `gemini/g1/agy-state/Acme/.dotfiles/antigravity-cli/brain/${UUID_7}/.system_generated/logs/transcript.jsonl`;

    for (const rel of [flatBrain, flatCliBrain, unscopedBrain, unscopedCliBrain, projBrain, projCliBrain, dotRepoCliBrain]) {
      await writeRel(r, rel);
    }

    // Stray files that must not be walked or classified.
    await writeRel(r, `gemini/g1/agy-state/random/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`);
    await writeRel(r, `gemini/g1/agy-state/Acme/.git/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`);
    await writeRel(r, `gemini/g1/agy-state/Acme/Widget/brain/${UUID_5}/.system_generated/logs/transcript_full.jsonl`);

    const found = new Map<string, TranscriptFile>();
    for await (const file of walkTranscripts(r)) {
      found.set(file.relPath, file);
    }

    expect([...found.keys()].sort()).toEqual([
      flatBrain,
      flatCliBrain,
      unscopedBrain,
      unscopedCliBrain,
      projBrain,
      projCliBrain,
      dotRepoCliBrain,
    ].sort());

    expect(found.get(flatBrain)).toMatchObject({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_1 });
    expect(found.get(flatCliBrain)).toMatchObject({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_2 });
    expect(found.get(unscopedBrain)).toMatchObject({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_3 });
    expect(found.get(unscopedCliBrain)).toMatchObject({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_4 });
    expect(found.get(projBrain)).toMatchObject({ tool: "gemini", identity: "g1", projectKey: "acme/widget", sessionId: UUID_5 });
    expect(found.get(projCliBrain)).toMatchObject({ tool: "gemini", identity: "g1", projectKey: "acme/gadget", sessionId: UUID_6 });
    expect(found.get(dotRepoCliBrain)).toMatchObject({ tool: "gemini", identity: "g1", projectKey: "acme/.dotfiles", sessionId: UUID_7 });
  });

  test("deduplicates in-root brain symlinks and skips escaping symlinks in partitioned roots", async () => {
    const r = await makeRoot();
    const realRel = `gemini/g1/agy-state/Acme/Widget/antigravity-cli/brain/${UUID_1}/.system_generated/logs/transcript.jsonl`;
    await writeRel(r, realRel);
    await symlink("antigravity-cli/brain", join(r, "gemini/g1/agy-state/Acme/Widget/brain"));

    const unscopedRel = `gemini/g1/agy-state/_unscoped/antigravity-cli/brain/${UUID_2}/.system_generated/logs/transcript.jsonl`;
    await writeRel(r, unscopedRel);
    await symlink("antigravity-cli/brain", join(r, "gemini/g1/agy-state/_unscoped/brain"));

    // Symlink escaping the root under a partitioned org/repo must be skipped.
    const outside = await makeRoot();
    await writeRel(outside, `${UUID_3}/.system_generated/logs/transcript.jsonl`);
    await mkdir(join(r, "gemini/g1/agy-state/Acme/Escaped"), { recursive: true });
    await symlink(outside, join(r, "gemini/g1/agy-state/Acme/Escaped/brain"));

    // Symlink at the org level must be ignored.
    const outsideOrg = await makeRoot();
    await writeRel(outsideOrg, `Repo/brain/${UUID_4}/.system_generated/logs/transcript.jsonl`);
    await symlink(outsideOrg, join(r, "gemini/g1/agy-state/LinkedOrg"));

    const found: TranscriptFile[] = [];
    for await (const file of walkTranscripts(r)) {
      found.push(file);
    }

    expect(found).toHaveLength(2);
    const bySession = new Map(found.map((f) => [f.sessionId, f]));
    expect(bySession.get(UUID_1)).toMatchObject({ tool: "gemini", identity: "g1", projectKey: "acme/widget", sessionId: UUID_1 });
    expect(bySession.get(UUID_2)).toMatchObject({ tool: "gemini", identity: "g1", projectKey: "_", sessionId: UUID_2 });
  });
});
