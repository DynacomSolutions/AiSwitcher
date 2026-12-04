import { afterEach, describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CliUsageError } from "../../../src/cli/errors.ts";
import { helpText } from "../../../src/cli/help.ts";
import { runSessionsCommand } from "../../../src/cli/sessions/dispatch.ts";
import { parseVerifyHostArgs, runSessionsVerifyHost } from "../../../src/cli/sessions/verify-host.ts";
import type { SessionTreeRow } from "../../../src/gateway/sessions/session-store.ts";
import { claudeSession, cleanTemps, makeFixture, msAt, tempDir } from "../../server/sessions-db-kit.ts";

afterEach(() => {
  process.exitCode = 0;
  return cleanTemps();
});

const SID = "11111111-2222-4333-8444-555555555555";
const CLAUDE_REL = `projects/-srv-example/${SID}.jsonl`;
const NOW = msAt(100);

function rawOfRow(row: SessionTreeRow): Record<string, unknown> {
  return {
    id: row.fileId,
    node: row.node,
    root: row.root,
    rel_path: row.relPath,
    generation: row.generation,
    kind: row.kind,
    origin: row.origin,
    pool: row.pool,
    identity: row.identity,
    session_ref: row.sessionRef,
    parent_ref: row.parentRef,
    agent_name: row.agentName,
    title: row.title,
    cwd: row.cwd,
    project: row.project,
    model: row.model,
    started_ms: row.startedAt,
    updated_ms: row.updatedAt,
    message_count: row.messageCount,
    committed_bytes: row.committedBytes,
    committed_lines: row.committedLines,
    indexed_bytes: row.indexedBytes,
  };
}

async function seedSingleSession() {
  const f = await makeFixture();
  const dir = await tempDir();
  const file = { kind: "claude" as const, relPath: CLAUDE_REL, identity: null, lines: claudeSession("v") };
  await f.writeFile(dir, file, msAt(9));
  const row = await f.add(file, 3);
  return { dir, row, raw: [rawOfRow(row)] };
}

describe("parseVerifyHostArgs", () => {
  test("parses both = and space forms and repeated --config-dir", () => {
    const parsed = parseVerifyHostArgs([
      "--node=node-a",
      "--config-dir",
      "/a",
      "--config-dir=/b",
      "--days=14",
      "--rows",
      "/rows.json",
      "--out=/out.json",
      "--strict",
      "--json",
    ]);
    expect(parsed).toMatchObject({
      node: "node-a",
      dirs: ["/a", "/b"],
      days: 14,
      rows: "/rows.json",
      out: "/out.json",
      strict: true,
      json: true,
      printSql: false,
    });
  });

  test("allows --print-sql without --node or --config-dir", () => {
    expect(parseVerifyHostArgs(["--print-sql"])).toMatchObject({ printSql: true, dirs: [] });
  });

  test("rejects missing required flags, bad --days and unknown flags", () => {
    expect(() => parseVerifyHostArgs(["--config-dir=/a"])).toThrow(CliUsageError);
    expect(() => parseVerifyHostArgs(["--node=node-a"])).toThrow(CliUsageError);
    expect(() => parseVerifyHostArgs(["--node=node-a", "--config-dir=/a", "--days=0"])).toThrow(CliUsageError);
    expect(() => parseVerifyHostArgs(["--node=node-a", "--config-dir=/a", "--bogus"])).toThrow(CliUsageError);
    expect(() => parseVerifyHostArgs(["--node", "--config-dir=/a"])).toThrow(CliUsageError);
  });
});

describe("runSessionsVerifyHost", () => {
  test("--print-sql outputs read-only SELECT and returns 0", async () => {
    const lines: string[] = [];
    const code = await runSessionsVerifyHost(["--print-sql"], { log: (l) => lines.push(l) });
    expect(code).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.startsWith("SELECT")).toBe(true);
    expect(lines[0]).toContain("'<node>'");
    expect(lines[0]).toContain("ARRAY['claude','codex']");
  });

  test("passes with --rows when host files match database rows and writes --out", async () => {
    const { dir, raw } = await seedSingleSession();
    const outDir = await tempDir();
    const rowsFile = join(outDir, "rows.json");
    const outFile = join(outDir, "report.json");
    await writeFile(rowsFile, JSON.stringify(raw));

    const lines: string[] = [];
    const code = await runSessionsVerifyHost(
      ["--node=node-a", `--config-dir=${dir}`, "--days=400", `--rows=${rowsFile}`, "--json", `--out=${outFile}`],
      { log: (l) => lines.push(l), now: NOW },
    );
    expect(code).toBe(0);
    const parsed = JSON.parse(lines[0]!);
    expect(parsed).toMatchObject({ node: "node-a", filesNodes: 1, dbNodes: 1, matched: 1, equal: 1, unexplained: 0 });
    expect(await readFile(outFile, "utf8")).toBe(`${lines[0]}\n`);
  });

  test("returns exit code 1 when an unexplained difference exists", async () => {
    const { dir, raw } = await seedSingleSession();
    raw[0]!.title = "Different title";
    const outDir = await tempDir();
    const rowsFile = join(outDir, "rows.json");
    await writeFile(rowsFile, JSON.stringify(raw));

    const lines: string[] = [];
    const code = await runSessionsVerifyHost(
      ["--node=node-a", `--config-dir=${dir}`, "--days=400", `--rows=${rowsFile}`],
      { log: (l) => lines.push(l), now: NOW },
    );
    expect(code).toBe(1);
    expect(lines[0]).toContain("[UNEXPLAINED]");
  });

  test("queries database using AIS_SESSIONS_DATABASE_URL fallback order when --rows is omitted", async () => {
    const { dir, raw } = await seedSingleSession();
    const seen: Array<{ url: string; node: string }> = [];
    const code = await runSessionsVerifyHost(["--node=node-a", `--config-dir=${dir}`, "--days=400"], {
      env: { AIS_GATEWAY_DATABASE_URL: "postgres://u@db.invalid/gw" },
      queryRows: async (url, node) => {
        seen.push({ url, node });
        return raw;
      },
      log: () => {},
      now: NOW,
    });
    expect(code).toBe(0);
    expect(seen).toEqual([{ url: "postgres://u@db.invalid/gw", node: "node-a" }]);
  });

  test("throws CliUsageError when no database URL is set and --rows is omitted", async () => {
    const { dir } = await seedSingleSession();
    await expect(
      runSessionsVerifyHost(["--node=node-a", `--config-dir=${dir}`], { env: {}, log: () => {} }),
    ).rejects.toThrow(CliUsageError);
  });

  test("throws CliUsageError when --rows does not contain a JSON array", async () => {
    const { dir } = await seedSingleSession();
    const outDir = await tempDir();
    const badFile = join(outDir, "bad.json");
    await writeFile(badFile, JSON.stringify({ not: "an-array" }));
    await expect(
      runSessionsVerifyHost(["--node=node-a", `--config-dir=${dir}`, `--rows=${badFile}`], { log: () => {} }),
    ).rejects.toThrow(CliUsageError);
  });
});

describe("runSessionsCommand and help", () => {
  test("dispatches verify-host and sets process.exitCode on failure", async () => {
    const { dir, raw } = await seedSingleSession();
    raw[0]!.title = "Mismatch";
    const outDir = await tempDir();
    const rowsFile = join(outDir, "rows.json");
    await writeFile(rowsFile, JSON.stringify(raw));

    await runSessionsCommand(["verify-host", "--node=node-a", `--config-dir=${dir}`, "--days=400", `--rows=${rowsFile}`], {
      log: () => {},
      now: NOW,
    });
    expect(process.exitCode).toBe(1);
  });

  test("rejects missing or unknown subcommand", async () => {
    await expect(runSessionsCommand([])).rejects.toThrow(CliUsageError);
    await expect(runSessionsCommand(["bogus"])).rejects.toThrow(CliUsageError);
  });

  test("help includes sessions verify-host", () => {
    expect(helpText(["sessions"])).toContain("verify-host");
    expect(helpText(["sessions", "verify-host"])).toContain("ais sessions verify-host");
  });
});
