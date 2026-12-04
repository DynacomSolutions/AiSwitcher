import { CliUsageError } from "../errors.ts";
import { runSessionsVerifyHost, type VerifyHostDeps } from "./verify-host.ts";

export async function runSessionsCommand(argv: string[], deps: VerifyHostDeps = {}): Promise<void> {
  const [subcommand, ...rest] = argv;
  if (subcommand === "verify-host") {
    const code = await runSessionsVerifyHost(rest, deps);
    if (code !== 0) process.exitCode = code;
    return;
  }
  throw new CliUsageError(
    subcommand
      ? `Unknown sessions subcommand "${subcommand}". Use "ais sessions verify-host".`
      : 'Missing sessions subcommand. Use "ais sessions verify-host".',
  );
}
