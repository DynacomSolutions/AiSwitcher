import type { BrowserTool } from "../../browser/clients.ts";
import { GATEWAY_PROVIDERS } from "../../gateway/types.ts";
import type { ParsedArgs } from "../args.ts";
import { runBrowserExtension, type ExtensionDeps } from "./extension.ts";
import { runBrowserAdmin, type BrowserCliDeps } from "./admin.ts";

export type { BrowserCliDeps };

const defaultDeps = (): BrowserCliDeps => ({
  fetch,
  kubectl: async () => ({ code: 0, stderr: "" }),
  out: (line) => console.info(line),
  now: () => Date.now(),
});

export async function runBrowserCommand(positionals: string[], flags: ParsedArgs["flags"], deps: Partial<BrowserCliDeps> & Partial<ExtensionDeps> = {}): Promise<void> {
  const [sub, ...rest] = positionals;
  if (sub === "mcp") {
    const { runMcpShim } = await import("../../browser/mcp-shim.ts");
    await runMcpShim();
    return;
  }
  if (sub === "headers") {
    const { browserHeaders, maskHeaders } = await import("../../browser/headers.ts");
    const tool = typeof flags.tool === "string" && (GATEWAY_PROVIDERS as readonly string[]).includes(flags.tool) ? (flags.tool as BrowserTool) : undefined;
    const configDir = typeof flags["config-dir"] === "string" ? flags["config-dir"] : undefined;
    // Helper form (--tool=<name>) and --reveal print real values: Claude and Codex read stdout as JSON headers. Plain output masks secrets.
    const headers = await browserHeaders({ env: process.env, tool, configDir });
    (deps.out ?? ((l: string) => process.stdout.write(`${l}\n`)))(JSON.stringify(flags.reveal === true || tool !== undefined ? headers : maskHeaders(headers)));
    return;
  }
  if (sub === "mcp-config") {
    const { runMcpConfig } = await import("./mcp-config.ts");
    if (!(await runMcpConfig(rest, flags, deps.out ? { out: deps.out } : {}))) process.exitCode = 1;
    return;
  }
  if (sub === "codex-config") {
    const { runCodexConfig } = await import("./codex-config.ts");
    if (!(await runCodexConfig(rest, flags, deps.out ? { out: deps.out } : {}))) process.exitCode = 1;
    return;
  }
  if (sub === "extension") {
    await runBrowserExtension(rest, flags, { ...(deps.extensionDir !== undefined ? { extensionDir: deps.extensionDir } : {}), ...(deps.home !== undefined ? { home: deps.home } : {}), ...(deps.fetch ? { fetch: deps.fetch } : {}), ...(deps.out ? { out: deps.out } : {}), ...(deps.env ? { env: deps.env } : {}), ...(deps.platform ? { platform: deps.platform } : {}), ...(deps.run ? { run: deps.run } : {}) });
    return;
  }
  await runBrowserAdmin(sub, rest, flags, { ...defaultDeps(), ...deps });
}
