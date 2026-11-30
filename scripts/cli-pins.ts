/**
 * Prints the provider CLI pins (src/cli/provider-clis.ts) as JSON, or writes them to src/cli/cli-pins.json with `--write`.
 * The committed file is what the cluster tests read. test/provider-contract.test.ts fails when it differs from the registry.
 */
import { join } from "node:path";
import { buildPins } from "../src/cli/provider-clis.ts";

const text = `${JSON.stringify(buildPins(), null, 2)}\n`;
if (process.argv.includes("--write")) {
  await Bun.write(join(import.meta.dir, "..", "src", "cli", "cli-pins.json"), text);
  console.log("wrote src/cli/cli-pins.json");
} else {
  process.stdout.write(text);
}
