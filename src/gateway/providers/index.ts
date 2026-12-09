import type { GatewayProvider } from "../types.ts";
import { basaltAdapter } from "./basalt.ts";
import { bedrockAdapter } from "./bedrock.ts";
import { claudeAdapter } from "./claude.ts";
import { codexAdapter } from "./codex.ts";
import { geminiAdapter } from "./gemini.ts";
import { grokAdapter } from "./grok.ts";
import { grokbuildAdapter } from "./grokbuild.ts";
import { kimiAdapter } from "./kimi.ts";
import { localllmAdapter } from "./localllm.ts";
import { opencodeAdapter } from "./opencode.ts";
import type { ProviderAdapter } from "./shared.ts";
import { subqAdapter } from "./subq.ts";
import { zaiAdapter } from "./zai.ts";

export type { PreparedRequest, ProviderAdapter, ProviderCredential, RequestRefusal, UsageStyle } from "./shared.ts";

const ADAPTERS: Record<GatewayProvider, ProviderAdapter> = {
  claude: claudeAdapter,
  codex: codexAdapter,
  kimi: kimiAdapter,
  grok: grokAdapter,
  zai: zaiAdapter,
  opencode: opencodeAdapter,
  gemini: geminiAdapter,
  subq: subqAdapter,
  bedrock: bedrockAdapter,
  grokbuild: grokbuildAdapter,
  localllm: localllmAdapter,
  basalt: basaltAdapter,
};

export function adapterFor(provider: GatewayProvider): ProviderAdapter {
  return ADAPTERS[provider];
}
