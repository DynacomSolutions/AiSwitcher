import { boolFlag, stringFlag, type ParsedArgs } from "../args.ts";
import { CliUsageError } from "../errors.ts";
import { checkIdentityTree, identityTreeCheckExitCode } from "../../gateway/identity-tree-check.ts";

export async function runIdentityTreeCheckCommand(
  positionals: string[],
  flags: ParsedArgs["flags"],
  out: (line: string) => void,
): Promise<number> {
  if (positionals.length || Object.keys(flags).some((flag) => flag !== "root" && flag !== "json")) {
    throw new CliUsageError("Usage: ais gateway identity-tree-check [--root <path>] [--json]");
  }
  const root = stringFlag(flags, "root") ?? process.env.AIS_TRANSCRIPT_ROOT?.trim();
  if (!root) throw new CliUsageError("Set AIS_TRANSCRIPT_ROOT or pass --root <path>");
  if (process.platform !== "linux") throw new CliUsageError("The identity tree check requires Linux");
  const findings = await checkIdentityTree(root).catch(() => {
    throw new CliUsageError("Cannot scan the identity root");
  });
  if (boolFlag(flags, "json")) out(JSON.stringify(findings));
  else for (const { tool, identity, class: classification, file } of findings) {
    out(`${tool} ${JSON.stringify(identity)} ${classification}${file === undefined ? "" : ` ${JSON.stringify(file)}`}`);
  }
  return identityTreeCheckExitCode(findings);
}
