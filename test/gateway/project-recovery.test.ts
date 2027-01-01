import { describe, expect, test } from "bun:test";
import { attachProjectContext, buildProjectContext } from "../../src/shared/project-context.ts";
import { resolveSessionProject, sessionFromHistoricalKey, type SessionEvidence } from "../../src/gateway/project-recovery.ts";
import { listRecoveryDays } from "../../src/gateway/project-recovery-pg.ts";
import type { SQL } from "bun";
import { verifiedSessionFolder } from "../../src/gateway/historical-ingest.ts";
import { classifyTranscript } from "../../src/gateway/transcripts/classify.ts";

const labels = ["acme-org/acme-app", "acme-org/acme-tools", "other-org/shared-lib", "second-org/shared-lib"];
const context = buildProjectContext({ explicitLabels: labels });
const known = attachProjectContext([...labels], context);

const evidence = (over: Partial<SessionEvidence>): SessionEvidence => ({ kind: "claude", records: [], parents: [], transcripts: [], ledgerLabels: [], ...over });
const record = (cwd: string | null, project: string | null = null) => ({ kind: "claude", project, cwd, paths: [] });

test("preview joins nested Claude subagents only for a verified archive account and native session", () => {
  const key = encodeURIComponent("/srv/repositories/acme-org/acme-app");
  for (const prefix of ["acct-a.projects", "acct-a/projects"]) {
    const root = `claude/${prefix}/${key}`;
    const relPath = "parent-fixture/subagents/deep/more/agent-a1.jsonl";
    const place = { kind: "claude", root, relPath };
    const ref = classifyTranscript(root + "/" + relPath)!;
    expect(verifiedSessionFolder(place, ref.identity, ref.sessionId)).toBe("_");
    expect(verifiedSessionFolder(place, ref.identity, ref.sessionId, true)).toBe(ref.projectKey);
    expect(verifiedSessionFolder(place, "acct-b", ref.sessionId, true)).toBe("_");
    expect(verifiedSessionFolder(place, ref.identity, "parent-fixture/a2", true)).toBe("_");
    for (const bad of ["..", ".hidden", "", "a//b"]) {
      expect(verifiedSessionFolder({ ...place, relPath: relPath.replace("deep", bad) }, ref.identity, ref.sessionId, true)).toBe("_");
    }
    const records = [{ ...record(null), paths: [place] }];
    expect(resolveSessionProject(evidence({ records }), known).label).toBeUndefined();
    expect(resolveSessionProject(evidence({ records }), known, true).label).toBe("acme-org/acme-app");
    expect(resolveSessionProject(evidence({ records, ledgerLabels: ["acme-org/acme-tools"] }), known, true).category).toBe("ambiguous_evidence");
  }
});

describe("resolveSessionProject", () => {
  test("a canonical folder and a subfolder of it are recovered", () => {
    expect(resolveSessionProject(evidence({ records: [record("/srv/repositories/acme-org/acme-app")] }), known)).toMatchObject({ category: "recovered", label: "acme-org/acme-app" });
    expect(resolveSessionProject(evidence({ records: [record("/srv/repositories/acme-org/acme-app/src/deep/dir")] }), known)).toMatchObject({ category: "recovered", label: "acme-org/acme-app" });
    expect(resolveSessionProject(evidence({ records: [record("/srv/repositories/.worktrees/acme-org/task-a/acme-app/src")] }), known)).toMatchObject({ label: "acme-org/acme-app" });
  });
  test("two different repositories are ambiguous", () => {
    const r = resolveSessionProject(evidence({ records: [record("/srv/repositories/acme-org/acme-app"), record("/srv/repositories/acme-org/acme-tools")] }), known);
    expect(r).toEqual({ category: "ambiguous_evidence" });
  });
  test("a stored project and a working folder on the same record can disagree", () => {
    const r = resolveSessionProject(evidence({
      records: [record("/srv/repositories/acme-org/acme-app", "acme-org/acme-tools")],
    }), known);
    expect(r.category).toBe("ambiguous_evidence");
  });
  test("a raw archive key cannot use a learned folder from another account", () => {
    const cwd = "/srv/fixture-checkouts/application";
    const withLearned = attachProjectContext([...labels], buildProjectContext({
      explicitLabels: labels, cwdEntries: [{ cwd, label: labels[0]! }],
    }));
    const r = resolveSessionProject(evidence({
      transcripts: [{ detectedProject: null, projectKey: encodeURIComponent(cwd) }],
    }), withLearned);
    expect(r.category).toBe("folder_not_attributable");
  });
  test("a live ledger label and a folder that disagree are ambiguous", () => {
    const r = resolveSessionProject(evidence({ records: [record("/srv/repositories/acme-org/acme-app")], ledgerLabels: ["acme-org/acme-tools"] }), known);
    expect(r.category).toBe("ambiguous_evidence");
  });
  test("a transcript detection and a folder agree; a parent that agrees only corroborates", () => {
    const r = resolveSessionProject(evidence({
      transcripts: [{ detectedProject: "acme-org/acme-app", projectKey: "_" }],
      records: [record("/srv/repositories/acme-org/acme-app/src")],
      parents: [{ project: null, cwd: "/srv/repositories/acme-org/acme-app" }],
    }), known);
    expect(r).toMatchObject({ category: "recovered", label: "acme-org/acme-app" });
    expect(r.sources).toContain("parent");
  });
  test("a fork: its own subfolder plus the same parent is recovered; a conflicting parent makes it ambiguous", () => {
    const own = [record("/srv/repositories/acme-org/acme-app/packages/x")];
    expect(resolveSessionProject(evidence({ records: own, parents: [{ project: null, cwd: "/srv/repositories/acme-org/acme-app" }] }), known).category).toBe("recovered");
    expect(resolveSessionProject(evidence({ records: own, parents: [{ project: null, cwd: "/srv/repositories/acme-org/acme-tools" }] }), known).category).toBe("ambiguous_evidence");
    expect(resolveSessionProject(evidence({ records: own, parents: [{ project: null, cwd: "/srv/repositories/acme-org/acme-app" }, { project: null, cwd: "/srv/repositories/acme-org/acme-tools" }] }), known).category).toBe("ambiguous_evidence");
  });
  test("a parent alone never gives a label", () => {
    const r = resolveSessionProject(evidence({ records: [record(null)], parents: [{ project: null, cwd: "/srv/repositories/acme-org/acme-app" }] }), known);
    expect(r).toEqual({ category: "parent_uncorroborated" });
  });
  test("a folder name alone never gives a label (no unique-owner tier)", () => {
    expect(resolveSessionProject(evidence({ records: [record("/work/stuff/acme-app")] }), known).category).toBe("folder_not_attributable");
    expect(resolveSessionProject(evidence({ records: [record("/work/stuff/acme-app/src")] }), known).label).toBeUndefined();
  });
  test("categories for no evidence", () => {
    expect(resolveSessionProject(evidence({}), known).category).toBe("no_session_record");
    expect(resolveSessionProject(evidence({ records: [record(null)] }), known).category).toBe("no_folder_evidence");
    expect(resolveSessionProject(evidence({ records: [record("/home/fixture-user")] }), known).category).toBe("folder_not_attributable");
  });
});

describe("sessionFromHistoricalKey", () => {
  test("reads the exact Claude subagent reference emitted by the archive", () => {
    const path = "claude/acct-a/projects/-srv-repositories-acme-org-acme-app/parent-fixture/subagents/nested/agent-agent-fixture.jsonl";
    const sessionId = classifyTranscript(path)?.sessionId;
    expect(sessionId).toBe("parent-fixture/agent-fixture");
    const key = `tr:claude:acct-a:${sessionId}:i:0`;
    expect(sessionFromHistoricalKey("claude", "acct-a", key)).toBe(sessionId!);
    expect(sessionFromHistoricalKey("claude", "acct-b", key)).toBeNull();
    expect(sessionFromHistoricalKey("claude", "acct-a", `tr:claude:acct-a:${sessionId}`)).toBeNull();
    expect(sessionFromHistoricalKey("claude", "acct-a", `tr:claude:acct-a:${sessionId}/nested:1`)).toBeNull();
    expect(sessionFromHistoricalKey("codex", "acct-a", `tr:codex:acct-a:${sessionId}:1`)).toBeNull();
  });
  test("accepts short agent IDs only in valid Claude subagent references", () => {
    const uuid = "11111111-1111-4111-8111-111111111111";
    const prefix = "claude/acct-a/projects/-srv-fixture/" + uuid + "/subagents/deep/";
    const ref = classifyTranscript(prefix + "agent-a1.jsonl")!;
    expect(ref.sessionId).toBe(uuid + "/a1");
    expect(sessionFromHistoricalKey(ref.tool, ref.identity, "tr:claude:acct-a:" + ref.sessionId + ":i:0")).toBe(ref.sessionId);
    for (const name of ["agent-.jsonl", "agent-..jsonl", "agent-_a1.jsonl", "agent-a 1.jsonl"]) {
      const malformed = classifyTranscript(prefix + name)!;
      expect(sessionFromHistoricalKey(ref.tool, ref.identity, "tr:claude:acct-a:" + malformed.sessionId + ":i:0")).toBeNull();
    }
    for (const provider of ["codex", "kimi", "gemini", "subq"]) {
      expect(sessionFromHistoricalKey(provider, ref.identity, "tr:" + provider + ":acct-a:" + ref.sessionId + ":i:0")).toBeNull();
    }
    expect(sessionFromHistoricalKey("claude", ref.identity, "tr:claude:acct-a:a1:i:0")).toBeNull();
  });
  test("reads the session only from the row's own provider and identity", () => {
    expect(sessionFromHistoricalKey("claude", "acct-a", "tr:claude:acct-a:sess-0001:msg:1")).toBe("sess-0001");
    expect(sessionFromHistoricalKey("codex", "acct-a", "tr:codex:acct-a:sess-0001:7")).toBe("sess-0001");
    expect(sessionFromHistoricalKey("kimi", "acct-a", "tr:kimi:acct-a:sess-0001:10:20")).toBe("sess-0001");
    // Another account or another tool in the key: no proof.
    expect(sessionFromHistoricalKey("claude", "acct-b", "tr:claude:acct-a:sess-0001:1")).toBeNull();
    expect(sessionFromHistoricalKey("codex", "acct-a", "tr:claude:acct-a:sess-0001:1")).toBeNull();
    // An identity that is a prefix of another does not match.
    expect(sessionFromHistoricalKey("claude", "acct", "tr:claude:acct-a:sess-0001:1")).toBeNull();
  });
  test("skips Pi, host history, unknown tools, an empty or unsafe session and a missing key", () => {
    expect(sessionFromHistoricalKey("anthropic", "acct-a", "tr:pi:anthropic:acct-a:sess-0001:1")).toBeNull();
    expect(sessionFromHistoricalKey("pi", "acct-a", "tr:pi:acct-a:sess-0001:1")).toBeNull();
    expect(sessionFromHistoricalKey("claude", "acct-a", "hh:claude:acct-a:2026-06-01")).toBeNull();
    expect(sessionFromHistoricalKey("claude", "acct-a", "tr:claude:acct-a::1")).toBeNull();
    expect(sessionFromHistoricalKey("claude", "acct-a", "tr:claude:acct-a:a/b:1")).toBeNull();
    expect(sessionFromHistoricalKey("claude", "acct-a", "tr:claude:acct-a:short:1")).toBeNull();
    expect(sessionFromHistoricalKey("claude", "acct-a", null)).toBeNull();
  });
});

describe("listRecoveryDays", () => {
  function fakeTx(ledgerDays: ReadonlySet<string>, provenanceDays: readonly string[]) {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const tx = {
      async unsafe(sql: string, params: unknown[] = []) {
        calls.push({ sql, params });
        if (sql.includes("FROM gateway_usage g")) {
          const day = String(params[0]).slice(0, 10);
          return ledgerDays.has(day) ? [{ found: 1 }] : [];
        }
        if (sql.includes("FROM gateway_usage_project_recovery_rows p")) {
          return provenanceDays.map((day) => ({ day }));
        }
        throw new Error(`unexpected query: ${sql}`);
      },
    } as unknown as SQL;
    return { tx, calls };
  }

  test("splits the UNION into per-day ledger probes and one provenance query, deduplicating and sorting ascending", async () => {
    const { tx, calls } = fakeTx(
      new Set(["2026-06-02", "2026-06-04"]),
      ["2026-06-04", "2026-06-01", "2026-06-03", "2026-06-01"],
    );
    const days = await listRecoveryDays(tx, "2026-06-01", "2026-06-05");
    expect(days).toEqual(["2026-06-01", "2026-06-02", "2026-06-03", "2026-06-04"]);

    const ledgerCalls = calls.filter((c) => c.sql.includes("FROM gateway_usage g"));
    const provCalls = calls.filter((c) => c.sql.includes("FROM gateway_usage_project_recovery_rows p"));
    expect(ledgerCalls).toHaveLength(4);
    expect(provCalls).toHaveLength(1);
    expect(ledgerCalls.map((c) => c.params)).toEqual([
      ["2026-06-01T00:00:00Z", "2026-06-02T00:00:00Z"],
      ["2026-06-02T00:00:00Z", "2026-06-03T00:00:00Z"],
      ["2026-06-03T00:00:00Z", "2026-06-04T00:00:00Z"],
      ["2026-06-04T00:00:00Z", "2026-06-05T00:00:00Z"],
    ]);
    for (const c of ledgerCalls) {
      expect(c.sql).not.toMatch(/\bUNION\b/i);
      expect(c.sql).not.toMatch(/\bGROUP BY\b/i);
      expect(c.sql).not.toMatch(/\bDISTINCT\b/i);
      expect(c.sql).not.toMatch(/\bto_char\b/i);
      expect(c.sql).toMatch(/\bLIMIT 1\b/i);
    }
    expect(provCalls[0]!.sql).not.toMatch(/\bUNION\b/i);
    expect(provCalls[0]!.params).toEqual(["2026-06-01T00:00:00Z", "2026-06-05T00:00:00Z"]);
  });

  test("handles empty and single-source branches", async () => {
    const empty = fakeTx(new Set(), []);
    expect(await listRecoveryDays(empty.tx, "2026-06-01", "2026-06-03")).toEqual([]);

    const ledgerOnly = fakeTx(new Set(["2026-06-02"]), []);
    expect(await listRecoveryDays(ledgerOnly.tx, "2026-06-01", "2026-06-03")).toEqual(["2026-06-02"]);

    const provOnly = fakeTx(new Set(), ["2026-06-02", "2026-06-01"]);
    expect(await listRecoveryDays(provOnly.tx, "2026-06-01", "2026-06-03")).toEqual(["2026-06-01", "2026-06-02"]);

    const reversed = fakeTx(new Set(["2026-06-01"]), ["2026-06-01"]);
    expect(await listRecoveryDays(reversed.tx, "2026-06-03", "2026-06-03")).toEqual([]);
    expect(reversed.calls).toHaveLength(0);
  });

  test("skips compressed days before probing gateway_usage while keeping provenance days", async () => {
    const { tx, calls } = fakeTx(
      new Set(["2026-06-01", "2026-06-02", "2026-06-03"]),
      ["2026-06-02"],
    );
    const compressed = new Set(["2026-06-01", "2026-06-02"]);
    const days = await listRecoveryDays(tx, "2026-06-01", "2026-06-04", compressed);
    expect(days).toEqual(["2026-06-02", "2026-06-03"]);

    const ledgerCalls = calls.filter((c) => c.sql.includes("FROM gateway_usage g"));
    expect(ledgerCalls.map((c) => c.params)).toEqual([
      ["2026-06-03T00:00:00Z", "2026-06-04T00:00:00Z"],
    ]);
  });

  test("skips all gateway_usage probes when every day in range is compressed", async () => {
    const { tx, calls } = fakeTx(new Set(["2026-06-01", "2026-06-02"]), []);
    const compressed = new Set(["2026-06-01", "2026-06-02"]);
    const days = await listRecoveryDays(tx, "2026-06-01", "2026-06-03", compressed);
    expect(days).toEqual([]);
    expect(calls.filter((c) => c.sql.includes("FROM gateway_usage g"))).toHaveLength(0);
  });
});

describe("AIS_GATEWAY_DISABLE_PROJECT_RECOVERY kill-switch", () => {
  test("serve.ts and server/historical-ingest.ts disable recoverProjects when env is 1", async () => {
    const serveSrc = await Bun.file(new URL("../../src/gateway/serve.ts", import.meta.url)).text();
    const serverSrc = await Bun.file(new URL("../../src/server/historical-ingest.ts", import.meta.url)).text();
    expect(serveSrc).toContain('recoverProjects: process.env.AIS_GATEWAY_DISABLE_PROJECT_RECOVERY !== "1"');
    expect(serverSrc).toContain('recoverProjects: env.AIS_GATEWAY_DISABLE_PROJECT_RECOVERY !== "1"');
  });

  test("evaluateRange passes ctx.compressed to listRecoveryDays and preserves compressed stats", async () => {
    const recoverySrc = await Bun.file(new URL("../../src/gateway/project-recovery-pg.ts", import.meta.url)).text();
    expect(recoverySrc).toContain("listRecoveryDays(tx, from, through, ctx.compressed)");
    expect(recoverySrc).toContain("const keepDays = ctx.compressed.size === 0 ? days : [...new Set([...days, ...ctx.compressed])];");
  });
});
