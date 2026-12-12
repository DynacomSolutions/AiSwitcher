import { basename, dirname } from "node:path";
import { parseIdentitiesFile } from "../identities/store.ts";
import { CODEX_CONFIG } from "../identities/tool-configs.ts";
import type { Identity } from "../identities/types.ts";
import { aisBedrockRegistryPath } from "../shared/ais-home.ts";
import type { BedrockIdentityNames } from "./historical-ingest.ts";
import type { HomeFileKind, HomeFileRow, HomeStoreClient } from "./home-store.ts";

const REGISTRIES = [
  { tool: "Bedrock", kind: "derived", path: aisBedrockRegistryPath("") },
  { tool: "Codex", kind: "registry", path: `${basename(dirname(CODEX_CONFIG.identitiesJsonPath))}/identities.json` },
] as const satisfies readonly { tool: string; kind: HomeFileKind; path: string }[];

type RegistryTool = (typeof REGISTRIES)[number]["tool"];

export interface HistoricalBedrockRegistrySnapshot {
  identities: readonly BedrockIdentityNames[];
  registries: readonly RegistryTool[];
}

const namesOf = ({ name, aliases }: BedrockIdentityNames): string[] => [name, ...(aliases ?? [])];
const ownersOf = (identities: readonly Identity[]): Map<string, string> =>
  new Map(identities.flatMap((identity) => namesOf(identity).map((name) => [name, identity.name])));

function parseRegistry(row: HomeFileRow | undefined, tool: string, kind: HomeFileKind): Identity[] {
  if (row?.kind !== kind) throw new Error(`could not read the ${tool} identity registry`);
  try {
    return parseIdentitiesFile(JSON.parse(row.content.toString("utf8"))).identities;
  } catch {
    throw new Error(`the ${tool} identity registry is invalid`);
  }
}

/** Read account names for historical reconciliation. These names do not affect live account selection. */
export async function readHistoricalBedrockIdentities(store: Pick<HomeStoreClient, "list" | "get">): Promise<HistoricalBedrockRegistrySnapshot> {
  const files = await store.list();
  const paths = REGISTRIES.map(({ tool, kind, path }) => {
    const matches = files.filter((row) => row.kind === kind && (row.path === path || row.path.endsWith(`/${path}`)));
    if (matches.length > 1) throw new Error(`ambiguous ${tool} identity registry`);
    return matches[0]?.path;
  });
  const requested = paths.filter((path): path is string => path !== undefined);
  const rows = new Map((requested.length ? await store.get(requested) : []).map((row) => [row.path, row]));
  const [bedrock = [], codex = []] = REGISTRIES.map(({ tool, kind }, index) => {
    const path = paths[index];
    return path === undefined ? [] : parseRegistry(rows.get(path), tool, kind);
  });

  const bedrockOwners = ownersOf(bedrock);
  const codexOwners = ownersOf(codex);
  const registered = bedrock.filter((identity) => namesOf(identity).every((name) => {
    const codexOwner = codexOwners.get(name);
    return codexOwner === undefined || codexOwner === identity.name;
  }));
  // The host reported legacy Bedrock usage through Codex. Use retired account aliases
  // only when the Bedrock registry leaves every spelling of that account unclaimed.
  const legacy = codex.filter((identity) =>
    identity.retired && !identity.swapPool && identity.aliases?.length &&
    namesOf(identity).every((name) => !bedrockOwners.has(name)));

  return {
    identities: [...registered, ...legacy].map(({ name, aliases }) => ({ name, aliases })),
    registries: REGISTRIES.filter((_, index) => paths[index] !== undefined).map(({ tool }) => tool),
  };
}
