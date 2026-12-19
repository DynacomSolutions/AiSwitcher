import { describe, expect, test } from "bun:test";
import { readHistoricalBedrockIdentities } from "../../src/gateway/historical-bedrock-identities.ts";
import { bedrockRegistryFingerprint } from "../../src/gateway/historical-ingest-pg.ts";
import { splitBedrockHistoryByProject, type HistoricalUsageEvent } from "../../src/gateway/historical-ingest.ts";
import type { HomeFileRow, HomeStoreClient } from "../../src/gateway/home-store.ts";
import { CODEX_CONFIG } from "../../src/identities/tool-configs.ts";
import type { Identity } from "../../src/identities/types.ts";

const BEDROCK_PATH = ".ais/bedrock/identities.json";
const CODEX_PATH = "fixture-root/.codex/identities.json";
const DAY = "2026-08-10";
const legacy = fixtureIdentity("legacy-fixture", ["archive-fixture"], true);

function fixtureIdentity(name: string, aliases: string[], retired = false): Identity {
  return { name, aliases, retired, label: "Fixture account", configDir: "~/fixture-profile" };
}

function registry(path: string, kind: HomeFileRow["kind"], identities: Identity[]): HomeFileRow {
  return { path, kind, account: null, sha256: "", version: 1, content: Buffer.from(JSON.stringify({ version: 1, identities })) };
}

function fixtureStore(bedrock: Identity[] | undefined, codex: Identity[] | undefined, extra: HomeFileRow[] = []) {
  const rows = [...extra];
  if (codex !== undefined) rows.push(registry(CODEX_PATH, "registry", codex));
  if (bedrock !== undefined) rows.push(registry(BEDROCK_PATH, "derived", bedrock));
  const reads: string[][] = [];
  const store: Pick<HomeStoreClient, "list" | "get"> = {
    list: async () => rows.map(({ content: _content, ...meta }) => meta),
    get: async (paths) => {
      reads.push(paths);
      return rows.filter(({ path }) => paths.includes(path)).reverse();
    },
  };
  return { store, reads };
}

function history(identity = legacy.name): HistoricalUsageEvent {
  return {
    ts: `${DAY}T00:00:00.000Z`, historicalKey: `hh:bedrock:${identity}:${DAY}`,
    provider: "bedrock", identity, model: "fixture-model", project: null, sessionKey: null,
    client: "host-history", inputTokens: 91, outputTokens: 9, cacheReadTokens: 27,
    cacheWriteTokens: 13, estCostUsd: 7.123456789,
  };
}

const evidence = (identity: string, project: string, tokens: number, day = DAY) => ({ identity, day, project, tokens });

describe("historical Bedrock registry evidence", () => {
  test("reads only registry rows and splits retired Codex alias history without changing its totals", async () => {
    const { store, reads } = fixtureStore([], [legacy], [
      registry("fixture-root/.codex/identities/fixture-profile/auth.json", "login", []),
      registry("other-root/.codex/identities.json", "backup", []),
    ]);
    const { identities: aliases } = await readHistoricalBedrockIdentities(store);
    expect(reads).toEqual([[BEDROCK_PATH, CODEX_PATH]]);
    expect(aliases).toEqual([{ name: legacy.name, aliases: legacy.aliases }]);

    const matched = history();
    const unmatched = history("unrelated-fixture");
    const [first, second, residual] = splitBedrockHistoryByProject([matched, unmatched], [
      evidence("archive-fixture", "fixture-org/first", 60),
      evidence("archive-fixture", "fixture-org/second", 37),
    ], aliases);
    expect(first?.project).toBe("fixture-org/first");
    expect(second?.project).toBe("fixture-org/second");
    expect(residual).toBe(unmatched);
    expect(first?.identity).toBe(matched.identity);
    expect(second?.identity).toBe(matched.identity);
    for (const column of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens"] as const) {
      expect(first![column] + second![column]).toBe(matched[column]);
    }
    expect(Math.round((first!.estCostUsd! + second!.estCostUsd!) * 1e9)).toBe(Math.round(matched.estCostUsd! * 1e9));
  });

  test("cross-registry claims block alias matches while exact evidence still works", async () => {
    const { store } = fixtureStore([
      fixtureIdentity("other-bedrock-fixture", ["archive-fixture"]),
      fixtureIdentity("independent-bedrock-fixture", ["independent-alias-fixture"]),
    ], [legacy]);
    const { identities: aliases } = await readHistoricalBedrockIdentities(store);
    expect(aliases).toEqual([{ name: "independent-bedrock-fixture", aliases: ["independent-alias-fixture"] }]);
    const rows = [history(), history("other-bedrock-fixture")];
    expect(splitBedrockHistoryByProject(rows, [evidence("archive-fixture", "fixture-org/first", 100)], aliases)).toBe(rows);
    const [exact, other] = splitBedrockHistoryByProject(rows, [evidence(legacy.name, "fixture-org/first", 100)], aliases);
    expect(exact?.project).toBe("fixture-org/first");
    expect(other).toBe(rows[1]!);
  });

  test("Bedrock registry evidence takes precedence without adding Codex aliases", async () => {
    const bedrock = fixtureIdentity(legacy.name, ["current-fixture"]);
    const { identities: aliases } = await readHistoricalBedrockIdentities(fixtureStore([bedrock], [legacy]).store);
    expect(aliases).toEqual([{ name: bedrock.name, aliases: bedrock.aliases }]);
  });

  test("alias evidence still requires the same day, token tolerance and one account spelling", async () => {
    const { identities: aliases } = await readHistoricalBedrockIdentities(fixtureStore([], [legacy]).store);
    const rows = [history()];
    for (const item of [
      evidence("unrelated-fixture", "fixture-org/first", 100),
      evidence("archive-fixture", "fixture-org/first", 94),
      evidence("archive-fixture", "fixture-org/first", 100, "2026-08-11"),
    ]) {
      expect(splitBedrockHistoryByProject(rows, [item], aliases)).toBe(rows);
    }
    const twoNames = [...rows, history("archive-fixture")];
    const split = splitBedrockHistoryByProject(twoNames, [evidence("archive-fixture", "fixture-org/first", 100)], aliases);
    expect(split[0]).toBe(rows[0]!);
    expect(split[1]?.project).toBe("fixture-org/first");
  });

  test("changes to eligible aliases and retirement change the stored evidence fingerprint", async () => {
    const fingerprint = async (codex: Identity[]) => {
      const { identities, registries } = await readHistoricalBedrockIdentities(fixtureStore(undefined, codex).store);
      return bedrockRegistryFingerprint(identities, registries);
    };
    const retired = await fingerprint([legacy]);
    expect(await fingerprint([{ ...legacy, label: "Renamed fixture label" }])).toBe(retired);
    expect(await fingerprint([{ ...legacy, aliases: ["changed-fixture"] }])).not.toBe(retired);
    expect(await fingerprint([{ ...legacy, retired: false }])).toBe(await fingerprint([]));
    expect(retired).not.toBe(await fingerprint([]));
    expect(await fingerprint([{ ...legacy, swapPool: { accounts: ["member-fixture"] } }])).toBe(await fingerprint([]));
  });

  test("records the presence of each empty registry independently", async () => {
    const absent = await readHistoricalBedrockIdentities(fixtureStore(undefined, undefined).store);
    const bedrockOnly = await readHistoricalBedrockIdentities(fixtureStore([], undefined).store);
    const codexOnly = await readHistoricalBedrockIdentities(fixtureStore(undefined, []).store);
    const both = await readHistoricalBedrockIdentities(fixtureStore([], []).store);
    expect([absent, bedrockOnly, codexOnly, both]).toEqual([
      { identities: [], registries: [] },
      { identities: [], registries: ["Bedrock"] },
      { identities: [], registries: ["Codex"] },
      { identities: [], registries: ["Bedrock", "Codex"] },
    ]);
    expect(new Set([absent, bedrockOnly, codexOnly, both].map(({ identities, registries }) =>
      bedrockRegistryFingerprint(identities, registries))).size).toBe(4);
  });

  test("an ambiguous registry path fails before any file can supply evidence", async () => {
    const { store, reads } = fixtureStore([], [legacy], [registry(".codex/identities.json", "registry", [legacy])]);
    await expect(readHistoricalBedrockIdentities(store)).rejects.toThrow("ambiguous Codex identity registry");
    expect(reads).toEqual([]);
  });

  test("matches .codex/identities.json even when CODEX_CONFIG.identitiesJsonPath points to a temporary path", async () => {
    const previousPath = CODEX_CONFIG.identitiesJsonPath;
    CODEX_CONFIG.identitiesJsonPath = "/fixture-temp-dir/identities.json";
    try {
      const fresh = await import(
        `../../src/gateway/historical-bedrock-identities.ts?temp-codex=${Date.now()}`
      ) as typeof import("../../src/gateway/historical-bedrock-identities.ts");
      const { store, reads } = fixtureStore([], [legacy]);
      const result = await fresh.readHistoricalBedrockIdentities(store);
      expect(reads).toEqual([[BEDROCK_PATH, CODEX_PATH]]);
      expect(result).toEqual({
        identities: [{ name: legacy.name, aliases: legacy.aliases }],
        registries: ["Bedrock", "Codex"],
      });
    } finally {
      CODEX_CONFIG.identitiesJsonPath = previousPath;
    }
  });
});
