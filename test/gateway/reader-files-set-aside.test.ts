import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readerLoginFiles } from "../../src/gateway/credentials.ts";
import { HomeMirror } from "../../src/gateway/home-mirror.ts";
import type { HomeFileMeta, HomeStoreClient } from "../../src/gateway/home-store.ts";

// Every file a gateway reader opens for a login must be set aside when the database has no row for it, so a host file in a
// replica HOME is never served. A new reader file name fails this test until the set-aside covers it. Values are synthetic.

const PROVIDERS = ["claude", "codex", "grok", "kimi", "zai", "opencode", "gemini", "subq", "bedrock", "grokbuild"] as const;
// Marker files beside a Gemini grant carry no login.
const NOT_A_LOGIN = /(revoked|blocked)/;

const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
const emptyStore = { list: async (): Promise<HomeFileMeta[]> => [] } as unknown as HomeStoreClient;

describe("the set-aside covers every file the credential readers open", () => {
  for (const provider of PROVIDERS) {
    test(`${provider}: every reader login file under a member folder is set aside`, async () => {
      const home = await mkdtemp(join(tmpdir(), "ais-reader-files-"));
      dirs.push(home);
      // Tool folders for the registry-based tools, the member store for the rest: the readers take either.
      const toolRoot = ({ kimi: ".kimi-code", claude: ".claude", codex: ".codex", grok: ".grok", zai: ".zai", opencode: ".opencode" } as Record<string, string>)[provider];
      const folders = [join(home, ".ais", "gateway-members", provider, "id1"), ...(toolRoot ? [join(home, toolRoot, "identities", "id1")] : [])];
      const planted: string[] = [];
      for (const folder of folders) {
        for (const file of readerLoginFiles(provider, folder)) {
          if (NOT_A_LOGIN.test(file)) continue;
          await mkdir(dirname(file), { recursive: true });
          await writeFile(file, "SYNTHETIC_FIXTURE");
          planted.push(file);
        }
      }
      expect(planted.length).toBeGreaterThan(0);
      const mirror = new HomeMirror(emptyStore, { home, scratchHome: true, warn: () => undefined });
      await mirror.setAsideUnlistedLogins();
      const left = planted.filter((f) => existsSync(f));
      expect(left.map((f) => f.slice(home.length))).toEqual([]);
      for (const f of planted) expect(await readFile(`${f}.unlisted`, "utf8")).toBe("SYNTHETIC_FIXTURE");
    });
  }

  test("the credential reader source names no login file the walk does not know", async () => {
    const src = await readFile(join(import.meta.dir, "../../src/gateway/credentials.ts"), "utf8");
    const literals = new Set([...src.matchAll(/"([A-Za-z0-9_.-]+\.(?:json|db|toml|db-wal))"/g)].map((m) => m[1]!));
    const known = new Set(PROVIDERS.flatMap((p) => readerLoginFiles(p, "/d").map((f) => f.split("/").pop()!)));
    // Names that are not logins (a registry, a record file) may stay unlisted here on purpose.
    const ignore = new Set(["identities.json", ".claude.json"]);
    const unknown = [...literals].filter((n) => !known.has(n) && !ignore.has(n) && !NOT_A_LOGIN.test(n));
    expect(unknown).toEqual([]);
  });
});
