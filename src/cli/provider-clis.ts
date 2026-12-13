import type { GatewayProvider } from "../gateway/types.ts";
import type { InstanceKind } from "../t3/instances/plan.ts";
import { AGY_RELEASE_BUILDS, AGY_VERSION } from "./upgrade-agy.ts";
import { ZCODE_ACP_BINARY, ZCODE_ACP_SERVER_PACKAGE, ZCODE_ACP_SERVER_VERSION, ZCODE_APP_VERSION, ZCODE_BINARY, ZCODE_CLI_VERSION, ZCODE_RELEASE_BUILDS } from "./upgrade-zcode.ts";

/**
 * Every provider ships its CLI (owner rule, 29 Nov 2026: "when we add a provider in AIS it MUST include the support for its CLI").
 * This is the one registry. It is typed over GatewayProvider, so a new provider in `src/gateway/types.ts` is a compile error here until
 * its CLI is listed, and `test/provider-contract.test.ts` (capability `cli`) fails on every gap `providerCliGaps` finds: a provider
 * with no CLI, a CLI with no installer in `UPGRADE_SPECS`, a pinned CLI with no pin or checksum, a pin that `cli-pins.json` does not
 * carry, and a T3 instance kind whose binary is not listed (so Z.ai cannot pass on `crush` while T3 runs ZCode).
 *
 * `ais upgrade --pins` prints the pins as JSON. The cluster images take their versions from it (`podArgs` names the Dockerfile ARGs),
 * and a cluster test compares the two. The wrapped tool `pi` is not a gateway provider, so it has no row here.
 */

/** How a CLI version is chosen. */
export type CliPin =
  /** `ais upgrade` installs the newest release. `source` names where the newest release is read. The pods follow the host. */
  | { kind: "latest"; source: string }
  /** `ais upgrade` installs exactly this release and checks its checksum. A new release needs a new pin in a pull request. */
  | {
      kind: "source";
      /** The release version (the cluster ARG carries it). */
      version: string;
      /** What `<binary> --version` prints for this release (the row checks it). Equal to `version` unless the vendor differs. */
      probeVersion: string;
      /** The checksum of the release artefact, as the cluster images use it. */
      sha256?: string;
      sha512?: string;
      /** The npm package, when the pin is an exact npm version (no artefact checksum: npm verifies the registry integrity). */
      npmPackage?: string;
    };

export interface ProviderCli {
  /** The real binary name the CLI installs. */
  binary: string;
  /** `cfg.toolName` of its `UPGRADE_SPECS` entry (the installer). */
  upgradeTool: string;
  /** `wrapper`: an AIS shim launches it. `t3`: a T3 Code instance launches it. */
  roles: ReadonlyArray<"wrapper" | "t3">;
  pin: CliPin;
  /** Names of the Dockerfile ARGs of the cluster images that carry this CLI (`version`, and a checksum when pinned). Empty: no pod launches it. */
  podArgs: { version?: string; sha256?: string; sha512?: string };
}

const agyBuild = AGY_RELEASE_BUILDS["linux-x64"]!;
const zcodeBuild = ZCODE_RELEASE_BUILDS["linux-x64"]!;

export const PROVIDER_CLIS: Record<GatewayProvider, readonly ProviderCli[]> = {
  claude: [{ binary: "claude", upgradeTool: "claude", roles: ["wrapper", "t3"], pin: { kind: "latest", source: "npm:@anthropic-ai/claude-code" }, podArgs: { version: "CLAUDE_CODE_VERSION" } }],
  codex: [{ binary: "codex", upgradeTool: "codex", roles: ["wrapper", "t3"], pin: { kind: "latest", source: "npm:@openai/codex" }, podArgs: { version: "CODEX_VERSION" } }],
  kimi: [{ binary: "kimi", upgradeTool: "kimi", roles: ["wrapper", "t3"], pin: { kind: "latest", source: "npm:@moonshot-ai/kimi-code" }, podArgs: { version: "KIMI_CODE_VERSION" } }],
  grok: [{ binary: "grok", upgradeTool: "grok", roles: ["wrapper", "t3"], pin: { kind: "latest", source: "xai-stable-channel" }, podArgs: { version: "GROK_VERSION" } }],
  opencode: [{ binary: "opencode", upgradeTool: "opencode", roles: ["wrapper", "t3"], pin: { kind: "latest", source: "npm:@opencode/cli" }, podArgs: { version: "OPENCODE_VERSION" } }],
  zai: [
    // The shim `zai` launches the real `crush` CLI. No pod launches it.
    { binary: "crush", upgradeTool: "zai", roles: ["wrapper"], pin: { kind: "latest", source: "npm:@charmland/crush" }, podArgs: {} },
    // T3 runs ZCode and its ACP server (docs/agents/gateway.md, "Z.AI").
    {
      binary: ZCODE_BINARY,
      upgradeTool: "zcode",
      roles: ["t3"],
      pin: { kind: "source", version: ZCODE_APP_VERSION, probeVersion: ZCODE_CLI_VERSION, sha512: zcodeBuild.sha512 },
      podArgs: { version: "ZCODE_VERSION", sha512: "ZCODE_DEB_SHA512" },
    },
    {
      binary: ZCODE_ACP_BINARY,
      upgradeTool: "zcode-acp",
      roles: ["t3"],
      pin: { kind: "source", version: ZCODE_ACP_SERVER_VERSION, probeVersion: ZCODE_ACP_SERVER_VERSION, npmPackage: ZCODE_ACP_SERVER_PACKAGE },
      podArgs: { version: "ZCODE_ACP_SERVER_VERSION" },
    },
  ],
  // SubQ ships no CLI of its own (its docs configure OpenCode and VS Code with a custom OpenAI-compatible endpoint). Its CLI is
  // OpenCode, so the `opencode` shim and `ais upgrade opencode` carry it, and the T3 instance `t3-subq-<x>` runs it (role `t3`).
  subq: [{ binary: "opencode", upgradeTool: "opencode", roles: ["wrapper", "t3"], pin: { kind: "latest", source: "npm:@opencode/cli" }, podArgs: { version: "OPENCODE_VERSION" } }],
  // Bedrock is served to Claude Code (`CLAUDE_CODE_USE_BEDROCK=1`, native runtime endpoint) and to any OpenAI-compatible client (Mantle).
  // The CLI that ships with it is Claude Code, the same real binary and installer as the claude provider. No T3 instance kind runs it yet.
  bedrock: [{ binary: "claude", upgradeTool: "claude", roles: ["wrapper"], pin: { kind: "latest", source: "npm:@anthropic-ai/claude-code" }, podArgs: { version: "CLAUDE_CODE_VERSION" } }],
  // Grok Build (`cursor` driver in T3 0.1.14) runs through the @cursor/sdk bundled in T3; the companion CLI binary is grok.
  grokbuild: [{ binary: "grok", upgradeTool: "grok", roles: ["wrapper"], pin: { kind: "latest", source: "xai-stable-channel" }, podArgs: { version: "GROK_VERSION" } }],
  // Local LLM ships no CLI of its own: OpenCode carries it, and the T3 instance `t3-localllm-<x>` runs OpenCode ACP (role `t3`).
  localllm: [{ binary: "opencode", upgradeTool: "opencode", roles: ["wrapper", "t3"], pin: { kind: "latest", source: "npm:@opencode/cli" }, podArgs: { version: "OPENCODE_VERSION" } }],
  // Basalt ships no CLI of its own: OpenCode carries it, and the T3 instance `t3-basalt-<x>` runs OpenCode ACP (role `t3`).
  basalt: [{ binary: "opencode", upgradeTool: "opencode", roles: ["wrapper", "t3"], pin: { kind: "latest", source: "npm:@opencode/cli" }, podArgs: { version: "OPENCODE_VERSION" } }],
  // The Gemini CLI is deprecated: the Antigravity CLI (`agy`) is the Gemini client (docs/agents/gateway.md, "Gemini").
  gemini: [
    {
      binary: "agy",
      upgradeTool: "agy",
      roles: ["t3"],
      pin: { kind: "source", version: AGY_VERSION, probeVersion: AGY_VERSION, sha256: agyBuild.sha256, ...(agyBuild.sha512 !== undefined ? { sha512: agyBuild.sha512 } : {}) },
      podArgs: { version: "AGY_VERSION", sha512: "AGY_SHA512" },
    },
  ],
};

/** The binaries each T3 instance kind starts. Typed over InstanceKind: a new kind is a compile error until its binaries are listed. */
export const T3_KIND_BINARIES: Record<InstanceKind, readonly string[]> = {
  claude: ["claude"],
  codex: ["codex"],
  opencode: ["opencode"],
  grok: ["grok"],
  "acp-kimi": ["kimi"],
  "acp-zai": [ZCODE_BINARY, ZCODE_ACP_BINARY],
  "acp-gemini": ["agy"],
  antigravity: ["agy"],
  "opencode-subq": ["opencode"],
  "opencode-localllm": ["opencode"],
  "opencode-basalt": ["opencode"],
  "opencode-gemini": ["opencode"],
};

/** The shape of `cli-pins.json` (and of `ais upgrade --pins`, which adds `installed` for the `latest` pins). */
export interface CliPinsFile {
  schema: 1;
  providers: Record<string, Array<{ binary: string; roles: string[]; pin: CliPin; podArgs: ProviderCli["podArgs"]; installed?: string | null }>>;
}

/** The pins of the registry, as `cli-pins.json` holds them. Pure: no network, no probe. */
export function buildPins(registry: Readonly<Record<string, readonly ProviderCli[]>> = PROVIDER_CLIS): CliPinsFile {
  const providers: CliPinsFile["providers"] = {};
  for (const [provider, clis] of Object.entries(registry)) {
    providers[provider] = clis.map((c) => ({ binary: c.binary, roles: [...c.roles], pin: c.pin, podArgs: c.podArgs }));
  }
  return { schema: 1, providers };
}

export interface CliGapInputs {
  registry?: Record<string, readonly ProviderCli[]>;
  /** The installers: `UPGRADE_SPECS` of `upgrade.ts`. */
  specs: ReadonlyArray<{ cfg: { toolName: string; realBinaryName: string }; pinnedNpmVersion?: string }>;
  /** The T3 instance kinds of a provider (both Gemini forms). */
  kindsOf: (provider: string) => readonly InstanceKind[];
  /** The committed `cli-pins.json`. */
  pinsFile: CliPinsFile | undefined;
  kindBinaries?: Record<string, readonly string[]>;
}

const SHA256 = /^[0-9a-f]{64}$/;
const SHA512 = /^[0-9a-f]{128}$/;
const SEMVER = /^\d+\.\d+\.\d+$/;
const ARG_NAME = /^[A-Z][A-Z0-9_]*$/;

/** Every reason why a provider does not ship its CLI. Empty: the provider is complete. */
export function providerCliGaps(providers: readonly string[], inputs: CliGapInputs): string[] {
  const registry: Record<string, readonly ProviderCli[]> = inputs.registry ?? PROVIDER_CLIS;
  const kindBinaries = inputs.kindBinaries ?? T3_KIND_BINARIES;
  const gaps: string[] = [];
  for (const p of providers) {
    const clis = registry[p];
    if (!clis || clis.length === 0) {
      gaps.push(`${p}: no CLI in PROVIDER_CLIS (a provider must ship its CLI: install, pin, update, upgrade)`);
      continue;
    }
    for (const cli of clis) {
      const who = `${p}/${cli.binary}`;
      const spec = inputs.specs.find((s) => s.cfg.toolName === cli.upgradeTool && s.cfg.realBinaryName === cli.binary);
      if (!spec) gaps.push(`${who}: no UPGRADE_SPECS entry (toolName ${cli.upgradeTool}), so \`ais upgrade\` cannot install it`);
      if (cli.pin.kind === "source") {
        const pin = cli.pin;
        if (!SEMVER.test(pin.version) || !SEMVER.test(pin.probeVersion)) gaps.push(`${who}: the pin has no exact version`);
        if (pin.npmPackage === undefined && !(pin.sha256 !== undefined && SHA256.test(pin.sha256)) && !(pin.sha512 !== undefined && SHA512.test(pin.sha512))) gaps.push(`${who}: the pinned artefact has no checksum`);
        if (pin.sha256 !== undefined && !SHA256.test(pin.sha256)) gaps.push(`${who}: sha256 is not 64 hex characters`);
        if (pin.sha512 !== undefined && !SHA512.test(pin.sha512)) gaps.push(`${who}: sha512 is not 128 hex characters`);
        if (pin.npmPackage !== undefined && spec && spec.pinnedNpmVersion !== pin.version) gaps.push(`${who}: UPGRADE_SPECS does not install the exact npm pin ${pin.version}`);
        if (cli.podArgs.version === undefined) gaps.push(`${who}: a pinned CLI must name its pod ARG (podArgs.version) so the pod pin can be tested`);
        const committed = inputs.pinsFile?.providers[p]?.find((c) => c.binary === cli.binary)?.pin;
        if (JSON.stringify(committed) !== JSON.stringify(pin)) gaps.push(`${who}: cli-pins.json does not carry this pin (run \`bun run scripts/cli-pins.ts --write\`)`);
      }
      for (const [key, arg] of Object.entries(cli.podArgs)) if (!ARG_NAME.test(arg)) gaps.push(`${who}: pod ARG ${key} is not a Dockerfile ARG name`);
    }
    const t3Listed = new Set(clis.filter((c) => c.roles.includes("t3")).map((c) => c.binary));
    for (const kind of inputs.kindsOf(p)) {
      const wanted = kindBinaries[kind];
      if (!wanted || wanted.length === 0) gaps.push(`${p}: T3 kind ${kind} names no binary in T3_KIND_BINARIES`);
      for (const binary of wanted ?? []) if (!t3Listed.has(binary)) gaps.push(`${p}: T3 kind ${kind} runs ${binary}, which PROVIDER_CLIS does not list with role t3`);
    }
  }
  return gaps;
}
