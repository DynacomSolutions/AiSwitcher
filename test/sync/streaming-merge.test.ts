import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, renameSync, writeFileSync, writeSync } from "node:fs";
import { chmod, mkdtemp, mkdir, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  deduplicateUsageData,
  mergeJsonlFiles,
  mergeJsonlLineSets,
  mergeJsonlTail,
  readRecordedCwdFromJsonl,
  setJsonlAfterCreateHook,
  setJsonlWriter,
} from "../../src/sync/dedupe.ts";
import { hashPrefix, TAIL_MIN_BYTES, TAIL_PLAN_FILE, type HistoryManifest } from "../../src/sync/tail-sync.ts";
import {
  filesEqual,
  mergeIncomingProfileTree,
  setDirectOwnerProbe,
  setOpenScanner,
} from "../../src/sync/tree-merge.ts";
import { aisRemoteCacheDir } from "../../src/shared/ais-home.ts";
import type { ToolConfig } from "../../src/identities/types.ts";

const tempDirs: string[] = [];

afterEach(async () => {
  setDirectOwnerProbe();
  setOpenScanner();
  setJsonlAfterCreateHook();
  setJsonlWriter();
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeDir(prefix = "ais-stream-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function writeBytes(path: string, data: string | Buffer): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, data);
}

function codexConfig(home: string): ToolConfig {
  return {
    toolName: "codex",
    realBinaryName: "codex",
    envVarName: "CODEX_HOME",
    globalMemoryProjection: "codex-developer-instructions",
    identitiesJsonPath: join(home, ".codex", "identities.json"),
    identitiesRootDir: join(home, ".codex", "identities"),
  };
}

describe("streaming mergeJsonlFiles", () => {
  test("byte-identical multiset union with duplicate lines, multiple sources, non-ASCII UTF-8, and raw non-UTF-8 bytes", async () => {
    const dir = await makeDir();
    const srcA = join(dir, "a.jsonl");
    const srcB = join(dir, "b.jsonl");
    const srcC = join(dir, "c.jsonl");
    const dst = join(dir, "dst.jsonl");

    const linesA = [
      '{"id":1,"text":"SYNTHETIC_FIXTURE_shared"}',
      '{"id":2,"text":"SYNTHETIC_FIXTURE_dup"}',
      '{"id":2,"text":"SYNTHETIC_FIXTURE_dup"}',
      '{"id":3,"text":"SYNTHETIC_FIXTURE_unicode_ไทย_é_🚀"}',
    ];
    const linesB = [
      '{"id":1,"text":"SYNTHETIC_FIXTURE_shared"}',
      '{"id":2,"text":"SYNTHETIC_FIXTURE_dup"}',
      '{"id":2,"text":"SYNTHETIC_FIXTURE_dup"}',
      '{"id":2,"text":"SYNTHETIC_FIXTURE_dup"}',
      '{"id":4,"text":"SYNTHETIC_FIXTURE_from_b"}',
    ];
    const linesC = [
      '{"id":5,"text":"SYNTHETIC_FIXTURE_from_c"}',
    ];

    // Destination already has one occurrence of dup + local-only line.
    const initialDst = [
      '{"id":1,"text":"SYNTHETIC_FIXTURE_shared"}',
      '{"id":2,"text":"SYNTHETIC_FIXTURE_dup"}',
      '{"id":0,"text":"SYNTHETIC_FIXTURE_local"}',
    ];
    await writeBytes(dst, `${initialDst.join("\n")}\n`);
    await writeBytes(srcA, `${linesA.join("\n")}\n{"partial":true`);
    await writeBytes(srcB, `${linesB.join("\n")}\n`);
    await writeBytes(srcC, `${linesC.join("\n")}\n`);

    setDirectOwnerProbe(async () => false);
    expect(await mergeJsonlFiles([srcA, srcB, srcC], dst, false)).toBe("merged");

    const mergedLines = (await readFile(dst, "utf8")).slice(0, -1).split("\n");
    // Multiset: dst kept its order, then missing occurrences from A (1 dup + unicode),
    // then from B (1 more dup to reach max=3 + from_b), then from C (from_c).
    expect(mergedLines).toEqual([
      '{"id":1,"text":"SYNTHETIC_FIXTURE_shared"}',
      '{"id":2,"text":"SYNTHETIC_FIXTURE_dup"}',
      '{"id":0,"text":"SYNTHETIC_FIXTURE_local"}',
      '{"id":2,"text":"SYNTHETIC_FIXTURE_dup"}',
      '{"id":3,"text":"SYNTHETIC_FIXTURE_unicode_ไทย_é_🚀"}',
      '{"id":2,"text":"SYNTHETIC_FIXTURE_dup"}',
      '{"id":4,"text":"SYNTHETIC_FIXTURE_from_b"}',
      '{"id":5,"text":"SYNTHETIC_FIXTURE_from_c"}',
    ]);
    // Also cross-check missing-destination result against reference mergeJsonlLineSets.
    const freshDst = join(dir, "fresh-dst.jsonl");
    expect(await mergeJsonlFiles([srcA, srcB, srcC], freshDst, false)).toBe("merged");
    expect((await readFile(freshDst, "utf8")).slice(0, -1).split("\n")).toEqual(
      mergeJsonlLineSets([linesA, linesB, linesC]),
    );
    // Re-running is unchanged.
    expect(await mergeJsonlFiles([srcA, srcB, srcC], dst, false)).toBe("unchanged");

    // Raw invalid UTF-8 bytes survive byte-for-byte intact.
    const rawDst = join(dir, "raw-dst.jsonl");
    const rawSrc = join(dir, "raw-src.jsonl");
    const rawLine1 = Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a]);
    const rawLine2 = Buffer.from([0x7b, 0x80, 0x81, 0x7d, 0x0a]);
    await writeBytes(rawDst, rawLine1);
    await writeBytes(rawSrc, Buffer.concat([rawLine1, rawLine2]));
    expect(await mergeJsonlFiles([rawSrc], rawDst, false)).toBe("merged");
    expect(await readFile(rawDst)).toEqual(Buffer.concat([rawLine1, rawLine2]));
  });

  test("missing destination copies longest source dropping incomplete trailing line and merges additional sources", async () => {
    const dir = await makeDir();
    const shortSrc = join(dir, "short.jsonl");
    const longSrc = join(dir, "long.jsonl");
    const dst = join(dir, "missing.jsonl");

    await writeBytes(shortSrc, 'SYNTHETIC_FIXTURE_a\nSYNTHETIC_FIXTURE_only_short\nSYNTHETIC_FIXTURE_dup\nSYNTHETIC_FIXTURE_dup\n');
    await writeBytes(longSrc, 'SYNTHETIC_FIXTURE_a\nSYNTHETIC_FIXTURE_b\nSYNTHETIC_FIXTURE_c\nSYNTHETIC_FIXTURE_d\nSYNTHETIC_FIXTURE_dup\nSYNTHETIC_FIXTURE_half_written');

    expect(await mergeJsonlFiles([shortSrc, longSrc], dst, false)).toBe("merged");
    const result = await readFile(dst, "utf8");
    expect(result).toBe(
      "SYNTHETIC_FIXTURE_a\nSYNTHETIC_FIXTURE_b\nSYNTHETIC_FIXTURE_c\nSYNTHETIC_FIXTURE_d\nSYNTHETIC_FIXTURE_dup\nSYNTHETIC_FIXTURE_only_short\nSYNTHETIC_FIXTURE_dup\n",
    );
  });

  test("missing destination with single source containing only an incomplete line creates empty file", async () => {
    const dir = await makeDir();
    const src = join(dir, "partial.jsonl");
    const dst = join(dir, "dst.jsonl");
    await writeBytes(src, '{"incomplete":true');

    expect(await mergeJsonlFiles([src], dst, false)).toBe("merged");
    expect(await readFile(dst, "utf8")).toBe("");
  });

  test("existing empty destination receives all complete lines from sources", async () => {
    const dir = await makeDir();
    const src = join(dir, "src.jsonl");
    const dst = join(dir, "dst.jsonl");
    await writeBytes(dst, "");
    await writeBytes(src, "SYNTHETIC_FIXTURE_one\nSYNTHETIC_FIXTURE_two\nSYNTHETIC_FIXTURE_half");

    setDirectOwnerProbe(async () => false);
    expect(await mergeJsonlFiles([src], dst, false)).toBe("merged");
    expect(await readFile(dst, "utf8")).toBe("SYNTHETIC_FIXTURE_one\nSYNTHETIC_FIXTURE_two\n");
  });

  test("merges multi-MiB files across 1 MiB chunk boundaries in newline-aligned batches", async () => {
    const dir = await makeDir();
    const dst = join(dir, "dst.jsonl");
    const src = join(dir, "src.jsonl");
    // Build lines crossing multiple 1 MiB chunks including a single line > 1 MiB.
    const bigLine = `{"big":"${"A".repeat(1_300_000)}"}`;
    const commonLines = Array.from({ length: 600 }, (_, i) => `{"n":${i},"pad":"${"x".repeat(2000)}"}`);
    const extraLines = Array.from({ length: 600 }, (_, i) => `{"n":${1000 + i},"pad":"${"y".repeat(2000)}"}`);
    await writeBytes(dst, `${commonLines.join("\n")}\n`);
    await writeBytes(src, `${[...commonLines, bigLine, ...extraLines].join("\n")}\n`);

    setDirectOwnerProbe(async () => false);
    const batchSizes: number[] = [];
    const { writeSync } = await import("node:fs");
    setJsonlWriter((fd, payload) => {
      // Every flushed batch must end on a newline boundary.
      expect(payload[payload.length - 1]).toBe(10);
      batchSizes.push(payload.length);
      return writeSync(fd, payload, 0, payload.length);
    });

    expect(await mergeJsonlFiles([src], dst, false)).toBe("merged");
    expect(batchSizes.length).toBeGreaterThan(1);
    const finalBytes = await readFile(dst, "utf8");
    expect(finalBytes).toBe(`${[...commonLines, bigLine, ...extraLines].join("\n")}\n`);
  });
});

describe("streaming mergeJsonlTail and applyTails", () => {
  test("streams tail merge directly from file offset across multiple 1 MiB chunks with duplicates and non-ASCII", async () => {
    const dir = await makeDir();
    const live = join(dir, "live.jsonl");
    const sender = join(dir, "sender.jsonl");

    const prefix = `${Array.from({ length: 200 }, (_, i) => `{"p":${i},"pad":"${"a".repeat(2000)}"}`).join("\n")}\n`;
    const localExtra = '{"e":"dup"}\n{"e":"local_only_ไทย"}\n';
    const senderExtraLines = [
      '{"e":"dup"}',
      '{"e":"dup"}',
      ...Array.from({ length: 600 }, (_, i) => `{"t":${i},"pad":"${"b".repeat(2000)}"}`),
    ];
    const senderExtra = `${senderExtraLines.join("\n")}\n{"half":`;

    await writeBytes(live, prefix + localExtra);
    await writeBytes(sender, prefix + senderExtra);

    setDirectOwnerProbe(async () => false);
    const prefixHash = (await hashPrefix(sender, prefix.length))!;
    const senderStat = await stat(sender);
    const outcome = await mergeJsonlTail(
      live,
      prefix.length,
      prefixHash,
      { path: sender, start: prefix.length, end: senderStat.size },
    );
    expect(outcome).toBe("merged");

    const expectedTail = [
      '{"e":"dup"}',
      '{"e":"local_only_ไทย"}',
      '{"e":"dup"}',
      ...senderExtraLines.slice(2),
    ].join("\n") + "\n";
    expect(await readFile(live, "utf8")).toBe(prefix + expectedTail);
  });

  test("applyTails streams multi-MiB tail files without whole-file readFile", async () => {
    const root = await makeDir();
    const [home, tails, incoming] = [join(root, "home"), join(root, "tails"), join(root, "incoming")];
    const rel = ".codex/identities/personal/history.jsonl";
    const live = join(home, rel);
    const base = `${Array.from({ length: 1200 }, (_, i) => `{"n":${i},"pad":"${"z".repeat(1000)}"}`).join("\n")}\n`;
    const tailContent = `${Array.from({ length: 1200 }, (_, i) => `{"n":${2000 + i},"pad":"${"w".repeat(1000)}"}`).join("\n")}\n`;

    await writeBytes(live, base);
    await writeBytes(join(tails, rel), tailContent);
    await mkdir(incoming, { recursive: true });
    setDirectOwnerProbe(async () => false);

    const prefix = (await hashPrefix(live, base.length))!;
    const plan = {
      [rel]: { offset: base.length, size: base.length + tailContent.length, mtimeMs: 1_700_000_000_000, prefix },
    };
    await writeBytes(join(tails, TAIL_PLAN_FILE), JSON.stringify(plan));
    const manifest: HistoryManifest = { [rel]: { size: base.length, mtimeMs: 0 } };

    const result = await mergeIncomingProfileTree(incoming, { kind: "all" }, {
      home,
      tailsDir: tails,
      tailsManifest: manifest,
      purgeRetired: async () => ({ removed: [], warnings: [] }),
    });
    expect(result.mergedJsonlFiles).toBe(1);
    expect(result.needsFull).toBeUndefined();
    expect(await readFile(live, "utf8")).toBe(base + tailContent);
  });

  test("staged history larger than TAIL_MIN_BYTES merges via streaming file tail without Buffer.alloc", async () => {
    const root = await makeDir();
    const [home, incoming] = [join(root, "home"), join(root, "incoming")];
    const rel = ".codex/identities/personal/big.jsonl";
    const base = `${Array.from({ length: 1200 }, (_, i) => `{"n":${i},"pad":"${"q".repeat(1000)}"}`).join("\n")}\n`;
    expect(base.length).toBeGreaterThan(TAIL_MIN_BYTES);
    const added = `${Array.from({ length: 1200 }, (_, i) => `{"n":${5000 + i},"pad":"${"r".repeat(1000)}"}`).join("\n")}\n`;

    await writeBytes(join(home, rel), base);
    await writeBytes(join(incoming, rel), base + added);
    await utimes(join(home, rel), 1_700_000_000, 1_700_000_000);
    await utimes(join(incoming, rel), 1_700_000_010, 1_700_000_010);
    setDirectOwnerProbe(async () => false);

    const result = await mergeIncomingProfileTree(incoming, {
      kind: "identity",
      cfg: codexConfig(home),
      identityName: "personal",
    }, { home, purgeRetired: async () => ({ removed: [], warnings: [] }) });

    expect(result.mergedJsonlFiles).toBe(1);
    expect(await readFile(join(home, rel), "utf8")).toBe(base + added);
  });
});

describe("chunked preserveDeferredFile and filesEqual", () => {
  test("preserveDeferredFile handles multi-MiB identical, superseding, and divergent deferrals with streaming checks", async () => {
    const root = await makeDir();
    const [home, incoming] = [join(root, "home"), join(root, "incoming")];
    const rel = ".codex/identities/personal/deferred-big.jsonl";
    await writeBytes(join(home, rel), "SYNTHETIC_FIXTURE_incomplete");
    setDirectOwnerProbe(async () => false);
    setOpenScanner(async () => new Set());
    const scope = { kind: "identity" as const, cfg: codexConfig(home), identityName: "personal" };

    const chunk1 = `${Array.from({ length: 600 }, (_, i) => `{"k":${i},"pad":"${"m".repeat(2000)}"}`).join("\n")}\n`;
    const chunk2 = `${Array.from({ length: 200 }, (_, i) => `{"k":${600 + i},"pad":"${"n".repeat(2000)}"}`).join("\n")}\n`;
    const divergent = `${Array.from({ length: 600 }, (_, i) => `{"d":${i},"pad":"${"v".repeat(2000)}"}`).join("\n")}\n`;

    // 1. First deferral archives chunk1.
    await writeBytes(join(incoming, rel), chunk1);
    expect((await mergeIncomingProfileTree(incoming, scope, { home, purgeRetired: async () => ({ removed: [], warnings: [] }) })).preservedConflictPaths).toEqual([rel]);

    // 2. Replay of identical >1 MiB file returns false (no conflict recount).
    expect((await mergeIncomingProfileTree(incoming, scope, { home, purgeRetired: async () => ({ removed: [], warnings: [] }) })).preservedConflictPaths).toEqual([]);

    // 3. Superseding >1 MiB copy (prefix match) replaces deferred without creating unresolved archive.
    await writeBytes(join(incoming, rel), chunk1 + chunk2);
    expect((await mergeIncomingProfileTree(incoming, scope, { home, purgeRetired: async () => ({ removed: [], warnings: [] }) })).preservedConflictPaths).toEqual([rel]);
    const unresolvedDir = join(aisRemoteCacheDir(home), "merge-conflicts", "unresolved");
    expect(await readdir(unresolvedDir).catch(() => [])).toEqual([]);

    // 4. Reordered multiset-superset also supersedes without creating unresolved archive.
    await writeBytes(join(incoming, rel), chunk2 + chunk1);
    expect((await mergeIncomingProfileTree(incoming, scope, { home, purgeRetired: async () => ({ removed: [], warnings: [] }) })).preservedConflictPaths).toEqual([rel]);
    expect(await readdir(unresolvedDir).catch(() => [])).toEqual([]);

    // 5. Divergent >1 MiB copy archives displaced previous copy under unresolved/<sha256>/.
    await writeBytes(join(incoming, rel), divergent);
    expect((await mergeIncomingProfileTree(incoming, scope, { home, purgeRetired: async () => ({ removed: [], warnings: [] }) })).preservedConflictPaths).toEqual([rel]);
    const hashes = await readdir(unresolvedDir);
    expect(hashes).toHaveLength(1);
    expect(await readFile(join(unresolvedDir, hashes[0]!, "incoming", rel), "utf8")).toBe(chunk2 + chunk1);
    expect(await readFile(join(aisRemoteCacheDir(home), "merge-conflicts", "deferred", "incoming", rel), "utf8")).toBe(divergent);
  });

  test("filesEqual compares multi-MiB files in chunks and stops at first differing byte", async () => {
    const dir = await makeDir();
    const a = join(dir, "a.bin");
    const b = join(dir, "b.bin");
    const payload = Buffer.alloc(3 * 1024 * 1024, 0x61);
    await writeBytes(a, payload);
    await writeBytes(b, payload);
    expect(await filesEqual(a, b, false)).toBe(true);

    // Differ in the last chunk.
    const modified = Buffer.from(payload);
    modified[modified.length - 1] = 0x62;
    await writeBytes(b, modified);
    expect(await filesEqual(a, b, false)).toBe(false);
  });
});

describe("streaming readRecordedCwdFromJsonl", () => {
  test("stops early on large files without reading past 100 lines", async () => {
    const dir = await makeDir();
    const big = join(dir, "big.jsonl");
    const early = join(dir, "early.jsonl");

    // 10 MB file where cwd appears only on line 150 (past the 100-line limit).
    const filler = Array.from({ length: 149 }, (_, i) => `{"seq":${i},"pad":"${"x".repeat(400)}"}`).join("\n");
    const tail = Array.from({ length: 10_000 }, (_, i) => `{"seq":${200 + i},"pad":"${"y".repeat(1000)}"}`).join("\n");
    await writeBytes(big, `${filler}\n{"cwd":"/SYNTHETIC_FIXTURE/too-late"}\n${tail}\n`);

    const earlyFiller = Array.from({ length: 5 }, (_, i) => `{"seq":${i}}`).join("\n");
    await writeBytes(early, `${earlyFiller}\n{"payload":{"cwd":"/SYNTHETIC_FIXTURE/project"}}\n${tail}\n`);

    expect(await readRecordedCwdFromJsonl(early)).toBe("/SYNTHETIC_FIXTURE/project");

    if (process.platform === "linux") {
      const rchar = async () => Number(/^rchar: (\d+)/m.exec(await Bun.file("/proc/self/io").text())![1]);
      const before = await rchar();
      expect(await readRecordedCwdFromJsonl(big)).toBeUndefined();
      const bytesRead = (await rchar()) - before;
      const totalSize = (await stat(big)).size;
      expect(totalSize).toBeGreaterThan(8 * 1024 * 1024);
      // Must stop well before reading the full 10 MB file.
      expect(bytesRead).toBeLessThan(1024 * 1024);
    } else {
      expect(await readRecordedCwdFromJsonl(big)).toBeUndefined();
    }
  });

  test("deduplicateUsageData assigns legacy session using streamed recordedCwd", async () => {
    const home = await makeDir();
    const projectDir = join(home, "proj-a");
    await mkdir(projectDir, { recursive: true });
    await writeBytes(
      join(home, ".codex", "identities.json"),
      `${JSON.stringify({
        version: 1,
        identities: [
          { name: "work", label: "Work", configDir: join(home, ".codex", "identities", "work"), directories: [projectDir] },
          { name: "other", label: "Other", configDir: join(home, ".codex", "identities", "other") },
        ],
      })}\n`,
    );
    const id = "11111111-2222-4333-8444-555555555555";
    const legacy = join(home, ".codex", "sessions", "2027", "01", "02", `rollout-${id}.jsonl`);
    await writeBytes(legacy, `{"payload":{"cwd":${JSON.stringify(projectDir)}}}\n{"event":"ok"}\n`);

    const result = await deduplicateUsageData({ home, archiveRoot: join(home, "archive") });
    expect(result.assignedLegacySessions).toBe(1);
    const assigned = join(home, ".codex", "identities", "work", "sessions", "2027", "01", "02", `rollout-${id}.jsonl`);
    expect(await readFile(assigned, "utf8")).toBe(`{"payload":{"cwd":${JSON.stringify(projectDir)}}}\n{"event":"ok"}\n`);
  });
});

describe("streaming security review regressions (B1, N1-N5, edge cases)", () => {
  test("B1 existing destination: concurrent partial append after batch 1 aborts before batch 2 with 0 torn records", async () => {
    const dir = await makeDir();
    const dst = join(dir, "dst.jsonl");
    const src = join(dir, "src.jsonl");

    const initial = '{"seq":0,"text":"SYNTHETIC_FIXTURE_base"}\n';
    const additions = Array.from({ length: 1200 }, (_, i) => `{"seq":${i + 1},"pad":"${"a".repeat(2000)}"}`);
    await writeBytes(dst, initial);
    await writeBytes(src, `${initial}${additions.join("\n")}\n`);

    setDirectOwnerProbe(async () => false);
    const partialRecord = '{"live":"SYNTHETIC_FIXTURE_half_written';
    let batchCount = 0;
    setJsonlWriter((fd, payload) => {
      batchCount++;
      const written = writeSync(fd, payload, 0, payload.length);
      if (batchCount === 1) {
        appendFileSync(dst, partialRecord);
      }
      return written;
    });

    expect(await mergeJsonlFiles([src], dst, false)).toBe("deferred");
    expect(batchCount).toBe(1);
    const finalContent = await readFile(dst, "utf8");
    expect(finalContent.endsWith(partialRecord)).toBe(true);
    // Every complete line before the partial record must parse cleanly (0 torn records).
    const completePrefix = finalContent.slice(0, finalContent.length - partialRecord.length);
    expect(completePrefix.endsWith("\n")).toBe(true);
    for (const line of completePrefix.slice(0, -1).split("\n")) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  test("B1 missing destination: concurrent partial append after batch 1 aborts before batch 2 with 0 torn records", async () => {
    const dir = await makeDir();
    const src = join(dir, "src.jsonl");
    const dst = join(dir, "missing.jsonl");

    const lines = Array.from({ length: 1200 }, (_, i) => `{"seq":${i},"pad":"${"b".repeat(2000)}"}`);
    await writeBytes(src, `${lines.join("\n")}\n`);

    const partialRecord = '{"live":"SYNTHETIC_FIXTURE_missing_dst_half';
    let batchCount = 0;
    setJsonlWriter((fd, payload) => {
      batchCount++;
      const written = writeSync(fd, payload, 0, payload.length);
      if (batchCount === 1) {
        appendFileSync(dst, partialRecord);
      }
      return written;
    });

    expect(await mergeJsonlFiles([src], dst, false)).toBe("deferred");
    expect(batchCount).toBe(1);
    const finalContent = await readFile(dst, "utf8");
    expect(finalContent.endsWith(partialRecord)).toBe(true);
    const completePrefix = finalContent.slice(0, finalContent.length - partialRecord.length);
    expect(completePrefix.endsWith("\n")).toBe(true);
    for (const line of completePrefix.slice(0, -1).split("\n")) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  test("B1 missing destination: rename/replace after batch 1 aborts before batch 2", async () => {
    const dir = await makeDir();
    const src = join(dir, "src.jsonl");
    const dst = join(dir, "missing-rename.jsonl");
    const replacement = join(dir, "replacement.jsonl");

    const lines = Array.from({ length: 1200 }, (_, i) => `{"seq":${i},"pad":"${"r".repeat(2000)}"}`);
    await writeBytes(src, `${lines.join("\n")}\n`);

    let batchCount = 0;
    setJsonlWriter((fd, payload) => {
      batchCount++;
      const written = writeSync(fd, payload, 0, payload.length);
      if (batchCount === 1) {
        writeFileSync(replacement, '{"replaced":true}\n');
        renameSync(replacement, dst);
      }
      return written;
    });

    expect(await mergeJsonlFiles([src], dst, false)).toBe("deferred");
    expect(batchCount).toBe(1);
    expect(await readFile(dst, "utf8")).toBe('{"replaced":true}\n');
  });

  test("B1 mergeJsonlTail: concurrent partial append after batch 1 aborts before batch 2 with 0 torn records", async () => {
    const dir = await makeDir();
    const live = join(dir, "live.jsonl");
    const sender = join(dir, "sender.jsonl");

    const prefix = '{"p":0,"text":"SYNTHETIC_FIXTURE_prefix"}\n';
    const tailLines = Array.from({ length: 1200 }, (_, i) => `{"t":${i},"pad":"${"c".repeat(2000)}"}`);
    await writeBytes(live, prefix);
    await writeBytes(sender, `${prefix}${tailLines.join("\n")}\n`);

    setDirectOwnerProbe(async () => false);
    const partialRecord = '{"live":"SYNTHETIC_FIXTURE_tail_half';
    let batchCount = 0;
    setJsonlWriter((fd, payload) => {
      batchCount++;
      const written = writeSync(fd, payload, 0, payload.length);
      if (batchCount === 1) {
        appendFileSync(live, partialRecord);
      }
      return written;
    });

    const prefixHash = (await hashPrefix(sender, prefix.length))!;
    const senderStat = await stat(sender);
    expect(
      await mergeJsonlTail(live, prefix.length, prefixHash, { path: sender, start: prefix.length, end: senderStat.size }),
    ).toBe("deferred");
    expect(batchCount).toBe(1);
    const finalContent = await readFile(live, "utf8");
    expect(finalContent.endsWith(partialRecord)).toBe(true);
    const completePrefix = finalContent.slice(0, finalContent.length - partialRecord.length);
    expect(completePrefix.endsWith("\n")).toBe(true);
    for (const line of completePrefix.slice(0, -1).split("\n")) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });

  test("N1 applyTails: unreadable tail file falls back to needsFull instead of aborting profile merge", async () => {
    const root = await makeDir();
    const [home, tails, incoming] = [join(root, "home"), join(root, "tails"), join(root, "incoming")];
    const badRel = ".codex/identities/personal/unreadable.jsonl";
    const goodRel = ".codex/identities/personal/good.jsonl";
    const base = '{"n":0,"text":"SYNTHETIC_FIXTURE_base"}\n';
    const tailContent = '{"n":1,"text":"SYNTHETIC_FIXTURE_added"}\n';

    await writeBytes(join(home, badRel), base);
    await writeBytes(join(home, goodRel), base);
    const badTailPath = join(tails, badRel);
    await writeBytes(badTailPath, tailContent);
    await writeBytes(join(tails, goodRel), tailContent);
    await mkdir(incoming, { recursive: true });
    setDirectOwnerProbe(async () => false);

    const badPrefix = (await hashPrefix(join(home, badRel), base.length))!;
    const goodPrefix = (await hashPrefix(join(home, goodRel), base.length))!;
    const plan = {
      [badRel]: { offset: base.length, size: base.length + tailContent.length, mtimeMs: 1_700_000_000_000, prefix: badPrefix },
      [goodRel]: { offset: base.length, size: base.length + tailContent.length, mtimeMs: 1_700_000_000_000, prefix: goodPrefix },
    };
    await writeBytes(join(tails, TAIL_PLAN_FILE), JSON.stringify(plan));
    const manifest: HistoryManifest = {
      [badRel]: { size: base.length, mtimeMs: 0 },
      [goodRel]: { size: base.length, mtimeMs: 0 },
    };

    await chmod(badTailPath, 0o000);
    try {
      const result = await mergeIncomingProfileTree(incoming, { kind: "all" }, {
        home,
        tailsDir: tails,
        tailsManifest: manifest,
        purgeRetired: async () => ({ removed: [], warnings: [] }),
      });
      expect(result.needsFull).toEqual([badRel]);
      expect(result.mergedJsonlFiles).toBe(1);
      expect(await readFile(join(home, goodRel), "utf8")).toBe(base + tailContent);
      expect(await readFile(join(home, badRel), "utf8")).toBe(base);
    } finally {
      await chmod(badTailPath, 0o600);
    }
  });

  test("N2 mergeJsonlTail: tail file that shrinks after stat returns deferred instead of unchanged", async () => {
    const dir = await makeDir();
    const live = join(dir, "live.jsonl");
    const tailFile = join(dir, "tail.jsonl");

    const prefix = '{"p":0}\n';
    await writeBytes(live, prefix);
    await writeBytes(tailFile, '{"t":1}\n');
    setDirectOwnerProbe(async () => false);
    const prefixHash = (await hashPrefix(live, prefix.length))!;

    // Pass an end offset beyond the actual file size to simulate truncation after stat.
    const outcome = await mergeJsonlTail(live, prefix.length, prefixHash, { path: tailFile, start: 0, end: 500 });
    expect(outcome).toBe("deferred");
    expect(await readFile(live, "utf8")).toBe(prefix);
  });

  test("N3 mergeJsonlFiles: rethrows source read errors instead of swallowing them as deferred", async () => {
    const dir = await makeDir();
    const dst = join(dir, "dst.jsonl");
    const unreadableSrc = join(dir, "unreadable-src.jsonl");

    await writeBytes(dst, '{"a":1}\n');
    await writeBytes(unreadableSrc, '{"a":1}\n{"b":2}\n');
    setDirectOwnerProbe(async () => false);

    await chmod(unreadableSrc, 0o000);
    try {
      await expect(mergeJsonlFiles([unreadableSrc], dst, false)).rejects.toThrow();
    } finally {
      await chmod(unreadableSrc, 0o600);
    }
  });

  test("N4 oversized single line (>1 MiB) flushes pending batch first and writes directly", async () => {
    const dir = await makeDir();
    const dst = join(dir, "dst.jsonl");
    const src = join(dir, "src.jsonl");
    const missingDst = join(dir, "missing.jsonl");
    const baseSrc = join(dir, "base.jsonl");

    const beforeLine = '{"id":"before","text":"SYNTHETIC_FIXTURE_before"}';
    const hugeLine = `{"id":"huge","pad":"${"H".repeat(1_200_000)}"}`;
    const afterLine = '{"id":"after","text":"SYNTHETIC_FIXTURE_after"}';
    await writeBytes(dst, '{"id":"init"}\n');
    await writeBytes(baseSrc, '{"id":"init"}\n');
    await writeBytes(src, `{"id":"init"}\n${beforeLine}\n${hugeLine}\n${afterLine}\n`);

    setDirectOwnerProbe(async () => false);
    const existingBatches: number[] = [];
    setJsonlWriter((fd, payload) => {
      existingBatches.push(payload.length);
      return writeSync(fd, payload, 0, payload.length);
    });

    expect(await mergeJsonlFiles([src], dst, false)).toBe("merged");
    // Expect 3 separate batches: pending beforeLine, direct hugeLine, trailing afterLine.
    expect(existingBatches).toEqual([beforeLine.length + 1, hugeLine.length + 1, afterLine.length + 1]);
    expect(await readFile(dst, "utf8")).toBe(`{"id":"init"}\n${beforeLine}\n${hugeLine}\n${afterLine}\n`);

    // Also verify missing-destination extra-source path (JsonlBatchWriter):
    // baseSrc has more lines so it is chosen as basePath, forcing extraSrc through JsonlBatchWriter.
    const extraSrc = join(dir, "extra-huge.jsonl");
    const baseInit = '{"id":"init0"}\n{"id":"init1"}\n{"id":"init2"}\n{"id":"init3"}\n{"id":"init4"}\n';
    await writeBytes(baseSrc, baseInit);
    await writeBytes(extraSrc, `${beforeLine}\n${hugeLine}\n${afterLine}\n`);
    const missingBatches: number[] = [];
    setJsonlWriter((fd, payload) => {
      missingBatches.push(payload.length);
      return writeSync(fd, payload, 0, payload.length);
    });
    expect(await mergeJsonlFiles([baseSrc, extraSrc], missingDst, false)).toBe("merged");
    // Expect 4 batches: baseInit copy, pending beforeLine, direct hugeLine, trailing afterLine.
    expect(missingBatches).toEqual([baseInit.length, beforeLine.length + 1, hugeLine.length + 1, afterLine.length + 1]);
    expect(await readFile(missingDst, "utf8")).toBe(`${baseInit}${beforeLine}\n${hugeLine}\n${afterLine}\n`);
  });

  test("CRLF and blank lines are preserved byte-for-byte in existing and missing destination merges", async () => {
    const dir = await makeDir();
    const srcA = join(dir, "a.jsonl");
    const srcB = join(dir, "b.jsonl");
    const dst = join(dir, "dst.jsonl");
    const freshDst = join(dir, "fresh.jsonl");

    const rawDst = '{"id":1}\r\n\n{"id":2}\r\n';
    const rawA = '{"id":1}\r\n\n\n{"id":3}\r\n';
    const rawB = '{"id":1}\r\n{"id":4}\n\r\n';
    await writeBytes(dst, rawDst);
    await writeBytes(srcA, rawA);
    await writeBytes(srcB, rawB);

    setDirectOwnerProbe(async () => false);
    expect(await mergeJsonlFiles([srcA, srcB], dst, false)).toBe("merged");
    expect(await readFile(dst, "utf8")).toBe('{"id":1}\r\n\n{"id":2}\r\n\n{"id":3}\r\n{"id":4}\n\r\n');

    expect(await mergeJsonlFiles([srcA, srcB], freshDst, false)).toBe("merged");
    expect(await readFile(freshDst, "utf8")).toBe('{"id":1}\r\n\n\n{"id":3}\r\n{"id":4}\n\r\n');
  });

  test("missing destination >1 MiB streams base copy and extra source across multiple batches", async () => {
    const dir = await makeDir();
    const baseSrc = join(dir, "base.jsonl");
    const extraSrc = join(dir, "extra.jsonl");
    const dst = join(dir, "missing-big.jsonl");

    const baseLines = Array.from({ length: 1200 }, (_, i) => `{"base":${i},"pad":"${"x".repeat(2000)}"}`);
    const extraLines = Array.from({ length: 600 }, (_, i) => `{"extra":${i},"pad":"${"y".repeat(2000)}"}`);
    await writeBytes(baseSrc, `${baseLines.join("\n")}\n{"partial":true`);
    await writeBytes(extraSrc, `${[baseLines[0]!, ...extraLines].join("\n")}\n`);

    const batches: number[] = [];
    setJsonlWriter((fd, payload) => {
      expect(payload[payload.length - 1]).toBe(10);
      batches.push(payload.length);
      return writeSync(fd, payload, 0, payload.length);
    });

    expect(await mergeJsonlFiles([extraSrc, baseSrc], dst, false)).toBe("merged");
    expect(batches.length).toBeGreaterThan(2);
    expect(await readFile(dst, "utf8")).toBe(`${[...baseLines, ...extraLines].join("\n")}\n`);
  });

  test("short write on a later batch returns deferred and stops without writing further batches", async () => {
    const dir = await makeDir();
    const dst = join(dir, "dst.jsonl");
    const src = join(dir, "src.jsonl");

    const initial = '{"seq":0}\n';
    const additions = Array.from({ length: 1800 }, (_, i) => `{"seq":${i + 1},"pad":"${"s".repeat(2000)}"}`);
    await writeBytes(dst, initial);
    await writeBytes(src, `${initial}${additions.join("\n")}\n`);

    setDirectOwnerProbe(async () => false);
    let batchCount = 0;
    setJsonlWriter((fd, payload) => {
      batchCount++;
      if (batchCount === 2) {
        const partial = payload.subarray(0, 128);
        return writeSync(fd, partial, 0, partial.length);
      }
      return writeSync(fd, payload, 0, payload.length);
    });

    expect(await mergeJsonlFiles([src], dst, false)).toBe("deferred");
    expect(batchCount).toBe(2);
  });

  test("B1b missing destination: partial append after create before first source read aborts before batch 1 with 0 torn records", async () => {
    const dir = await makeDir();
    const src = join(dir, "src.jsonl");
    const dst = join(dir, "missing-first-batch.jsonl");

    await writeBytes(src, '{"seq":0,"text":"SYNTHETIC_FIXTURE_first"}\n{"seq":1,"text":"SYNTHETIC_FIXTURE_second"}\n');

    const partialRecord = '{"live":"half';
    let writeCount = 0;
    setJsonlWriter((fd, payload) => {
      writeCount++;
      return writeSync(fd, payload, 0, payload.length);
    });
    setJsonlAfterCreateHook((destination) => {
      setImmediate(() => {
        appendFileSync(destination, partialRecord);
      });
    });

    expect(await mergeJsonlFiles([src], dst, false)).toBe("deferred");
    expect(writeCount).toBe(0);
    expect(await readFile(dst, "utf8")).toBe(partialRecord);
  });

  test("B1b JsonlBatchWriter: partial append after base copy aborts before flushing extra source with 0 torn records", async () => {
    const dir = await makeDir();
    const baseSrc = join(dir, "base.jsonl");
    const extraSrc = join(dir, "extra.jsonl");
    const dst = join(dir, "missing-extra-race.jsonl");

    const baseContent = [
      '{"seq":0,"text":"SYNTHETIC_FIXTURE_base_0"}',
      '{"seq":1,"text":"SYNTHETIC_FIXTURE_base_1"}',
      '{"seq":2,"text":"SYNTHETIC_FIXTURE_base_2"}',
    ].join("\n") + "\n";
    const extraContent = [
      '{"seq":0,"text":"SYNTHETIC_FIXTURE_base_0"}',
      '{"seq":3,"text":"SYNTHETIC_FIXTURE_extra_only"}',
    ].join("\n") + "\n";
    await writeBytes(baseSrc, baseContent);
    await writeBytes(extraSrc, extraContent);

    const partialRecord = '{"live":"SYNTHETIC_FIXTURE_extra_half';
    let batchCount = 0;
    setJsonlWriter((fd, payload) => {
      batchCount++;
      const written = writeSync(fd, payload, 0, payload.length);
      if (batchCount === 1) {
        appendFileSync(dst, partialRecord);
      }
      return written;
    });

    expect(await mergeJsonlFiles([baseSrc, extraSrc], dst, false)).toBe("deferred");
    expect(batchCount).toBe(1);
    const finalContent = await readFile(dst, "utf8");
    expect(finalContent).toBe(baseContent + partialRecord);
    const completePrefix = finalContent.slice(0, finalContent.length - partialRecord.length);
    expect(completePrefix.endsWith("\n")).toBe(true);
    for (const line of completePrefix.slice(0, -1).split("\n")) {
      expect(() => JSON.parse(line)).not.toThrow();
    }
  });
});
