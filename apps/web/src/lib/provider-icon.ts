/** Monogram chips for providers without a libre icon mark. */
export const PROVIDER_MONOGRAMS: Record<string, { monogram: string; color: string }> = {
  xai: { monogram: "X", color: "#e4e4e7" },
  pi: { monogram: "π", color: "#f472b6" },
  opencode: { monogram: "O", color: "#2dd4bf" },
  subq: { monogram: "S", color: "#fb923c" },
  bedrock: { monogram: "B", color: "#ff9900" },
  "aws-bedrock": { monogram: "B", color: "#ff9900" },
  grokbuild: { monogram: "G", color: "#e4e4e7" },
  localllm: { monogram: "L", color: "#34d399" },
  basalt: { monogram: "B", color: "#38bdf8" },
};

/** Tool name (as the console and the CLI use it) to the provider whose mark it
 * carries. Tools not listed here resolve by their own name. */
export const TOOL_PROVIDER: Record<string, string> = {
  claude: "anthropic",
  codex: "openai",
  grok: "xai",
  kimi: "kimi",
  zai: "zai",
  zcode: "zai",
  pi: "pi",
  opencode: "opencode",
};

/** Resolves a provider or tool string to its canonical key and entry, falling back to a prefix match. */
export function resolveProviderEntry<T>(provider: string, entries: Record<string, T>): { key: string; entry: T | undefined } {
  const raw = provider.trim().toLowerCase();
  const key = TOOL_PROVIDER[raw] ?? raw;
  const entry = entries[key];
  if (entry) return { key, entry };
  // Model-flavoured provider strings ("anthropic/claude-...", "openai/gpt-...")
  // still resolve by prefix so unrelocated aliases keep their mark.
  const prefix = Object.keys(entries).find((known) => key.startsWith(`${known}/`) || key.startsWith(`${known}-`));
  return { key, entry: prefix ? entries[prefix] : undefined };
}
