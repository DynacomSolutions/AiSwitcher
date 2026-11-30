import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runSwapCommand } from "../../../src/cli/swap/dispatch.ts";
import { poolStatus } from "../../../src/identities/claude-swap-ops.ts";
import type { IdentitiesFile } from "../../../src/identities/types.ts";

// `GET /api/claude-swap` (poolStatus of claude-swap-ops) and `ais swap status --json` (runSwapCommand) print the pool rows.
// A usage reading that carries the raw provider body must never reach them.
const root = mkdtempSync(join(tmpdir(), "ais-status-body-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const registry = join(root, "identities.json");
const file: IdentitiesFile = {
  version: 1,
  identities: [
    { name: "a", label: "a", configDir: join(root, "a") },
    { name: "pool", label: "pool", configDir: join(root, "pool"), swapPool: { accounts: ["a"], active: "a" } },
  ],
};
writeFileSync(registry, JSON.stringify(file));

const fetchUsage = async () => ({
  status: "live" as const, maxUtilization: 30, windows: [{ label: "seven-day", utilization: 30 }], capturedAt: "2026-11-30T05:00:00.000Z",
  providerBody: { seven_day: { utilization: 30 } }, providerBodyAt: "2026-11-30T05:00:00.000Z",
});

test("the swap status rows carry no providerBody, for the console API and for `ais swap status --json`", async () => {
  const status = await poolStatus({ registryPath: registry, fetchUsage } as never, "pool");
  expect(JSON.stringify(status.rows)).not.toContain("providerBody");
  expect(status.rows[0]?.usage?.maxUtilization).toBe(30);

  const out: string[] = [];
  await runSwapCommand("claude", ["status"], { json: true }, { registryPath: registry, ledgerPath: join(root, "ledger.jsonl"), log: (l: string) => out.push(l), fetchUsage } as never);
  expect(out.join("\n")).not.toContain("providerBody");
  expect(JSON.parse(out.join("\n")).accounts[0].usage.maxUtilization).toBe(30);
});
