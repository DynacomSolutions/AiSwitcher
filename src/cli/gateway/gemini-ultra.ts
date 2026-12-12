import { openClawUltraReport } from "../../gateway/gemini-ultra-report.ts";
import { isGeminiIdentityName } from "../../identities/gemini-grant.ts";
import { stringFlag, type ParsedArgs } from "../args.ts";
import { CliUsageError } from "../errors.ts";
import { connect, type GatewayCliDeps } from "./apps.ts";

export async function runGeminiUltraCommand(
  args: string[],
  flags: ParsedArgs["flags"],
  deps: GatewayCliDeps,
  stdin: ReadableStream<Uint8Array> = Bun.stdin.stream(),
): Promise<void> {
  const identity = stringFlag(flags, "identity");
  if (args.length !== 1 || args[0] !== "import" || !identity || !isGeminiIdentityName(identity)) {
    throw new CliUsageError("Usage: ais gateway gemini-ultra import --identity=<name>  (OpenClaw status JSON on stdin)");
  }
  const reader = stdin.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 2 * 1024 * 1024) throw new CliUsageError("OpenClaw status JSON exceeds 2 MiB");
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
  let raw: unknown;
  try { raw = JSON.parse(text + decoder.decode()); } catch { throw new CliUsageError("Expected JSON from openclaw status --usage --json"); }
  const report = openClawUltraReport(raw);
  if (!report) throw new CliUsageError("OpenClaw did not report a usable Google AI Ultra allowance for a default Google OAuth profile");
  const { admin } = await connect(deps);
  const { json } = await admin.call("PUT", `/limits/gemini/${encodeURIComponent(identity)}/ultra-report`, report);
  deps.out(json.status === "older" ? "The gateway already has this report or a more recent one." : "Imported the Google AI Ultra allowance.");
}
