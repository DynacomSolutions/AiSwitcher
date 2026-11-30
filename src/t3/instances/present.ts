import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { t3Paths } from "../../identities/t3-anthropic-proxy.ts";
import { parseInstanceId } from "./plan.ts";

/**
 * True when T3 Code's settings.json holds a Gemini provider instance: `t3-gemini-<pool|identity>-acp` (ACP form) or `t3-gemini-<pool|identity>` (native `antigravity` form). `ais upgrade` installs
 * the Antigravity CLI (`agy`, which runs those entries) only then: the CLI has no wrapper of its own. A missing or unreadable file means no.
 */
export async function hasGeminiT3Instance(opts: { home?: string; env?: Record<string, string | undefined> } = {}): Promise<boolean> {
  return await hasT3InstanceOf("gemini", opts);
}

/**
 * True when T3 Code's settings.json holds a Z.AI provider instance (`t3-zai-<pool|identity>-acp`). `ais upgrade` installs the ZCode CLI
 * and its ACP server (which run those entries) only then. A missing or unreadable file means no.
 */
export async function hasZaiT3Instance(opts: { home?: string; env?: Record<string, string | undefined> } = {}): Promise<boolean> {
  return await hasT3InstanceOf("zai", opts);
}

async function hasT3InstanceOf(provider: string, opts: { home?: string; env?: Record<string, string | undefined> }): Promise<boolean> {
  try {
    const home = opts.home ?? homedir();
    const t3Home = t3Paths({ home, ...(opts.env ? { env: opts.env } : {}) }).t3Home;
    const settings = JSON.parse(await readFile(join(t3Home, "userdata", "settings.json"), "utf8")) as { providerInstances?: Record<string, unknown> };
    return Object.keys(settings.providerInstances ?? {}).some((id) => parseInstanceId(id)?.provider === provider);
  } catch {
    return false;
  }
}
