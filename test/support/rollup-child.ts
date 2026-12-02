// Child process of a rollup test: it starts a refresh whose source read never ends, so the test can kill it with SIGKILL in the
// middle of a target. Arguments: <rollup root> <config dir> <projection cache dir>. Synthetic data only.
import { installRollupTermHandler, refreshBreakdownRollups } from "../../src/cli/usage/breakdown-daily.ts";

// A planned stop (SIGTERM) must leave no attempt mark and no lock, as the scan child does.
installRollupTermHandler();
const [root, config, cache] = process.argv.slice(2) as [string, string, string];
await refreshBreakdownRollups({
  rollupRoot: root,
  zone: "UTC",
  projectionCacheDir: cache,
  readLines: async function* () { await new Promise<void>(() => undefined); yield ""; },
  targets: async () => [{ toolName: "claude", identity: { name: "killed", label: "killed", configDir: config } }],
});
