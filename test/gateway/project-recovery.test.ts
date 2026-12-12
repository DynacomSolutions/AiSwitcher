import { describe, expect, test } from "bun:test";
import { attachProjectContext, buildProjectContext, labelFromUniqueOwnerFolder } from "../../src/shared/project-context.ts";
import { resolveSessionProject, type SessionEvidence } from "../../src/gateway/project-recovery.ts";

const context = buildProjectContext({ explicitLabels: ["acme-org/acme-app", "acme-org/acme-tools", "other-org/shared-lib", "second-org/shared-lib"] });
const known = attachProjectContext(["acme-org/acme-app", "acme-org/acme-tools", "other-org/shared-lib", "second-org/shared-lib"], context);

const evidence = (over: Partial<SessionEvidence>): SessionEvidence => ({ kind: "claude", records: [], parents: [], transcripts: [], ledgerLabels: [], ...over });
const record = (cwd: string | null, project: string | null = null) => ({ kind: "claude", project, cwd, paths: [] });

describe("labelFromUniqueOwnerFolder", () => {
  test("answers only for one repository name with one known owner", () => {
    expect(labelFromUniqueOwnerFolder("/work/stuff/acme-app/src", context)).toBe("acme-org/acme-app");
    expect(labelFromUniqueOwnerFolder("/work/stuff/shared-lib", context)).toBeUndefined();
    expect(labelFromUniqueOwnerFolder("/work/acme-app/acme-tools", context)).toBeUndefined();
    expect(labelFromUniqueOwnerFolder("/home/fixture-user", context)).toBeUndefined();
    expect(labelFromUniqueOwnerFolder("/acme-app", context)).toBeUndefined();
    expect(labelFromUniqueOwnerFolder("/work/stuff/acme-app", undefined)).toBeUndefined();
  });
});

describe("resolveSessionProject", () => {
  test("a canonical folder is recovered", () => {
    expect(resolveSessionProject(evidence({ records: [record("/srv/repositories/acme-org/acme-app/src")] }), known)).toEqual({ category: "recovered", label: "acme-org/acme-app" });
  });
  test("two different repositories are ambiguous", () => {
    const r = resolveSessionProject(evidence({ records: [record("/srv/repositories/acme-org/acme-app"), record("/srv/repositories/acme-org/acme-tools")] }), known);
    expect(r).toEqual({ category: "ambiguous_evidence" });
  });
  test("a ledger sibling and a folder that disagree are ambiguous", () => {
    const r = resolveSessionProject(evidence({ records: [record("/srv/repositories/acme-org/acme-app")], ledgerLabels: ["acme-org/acme-tools"] }), known);
    expect(r.category).toBe("ambiguous_evidence");
  });
  test("a transcript detection and a parent agree", () => {
    const r = resolveSessionProject(evidence({ transcripts: [{ detectedProject: "acme-org/acme-app", projectKey: "_" }], parents: [{ project: null, cwd: "/srv/repositories/acme-org/acme-app" }] }), known);
    expect(r).toEqual({ category: "recovered", label: "acme-org/acme-app" });
  });
  test("the unique-owner folder tier is reported on its own and loses to a contradiction", () => {
    expect(resolveSessionProject(evidence({ records: [record("/work/stuff/acme-app")] }), known)).toEqual({ category: "recovered_unique_owner", label: "acme-org/acme-app" });
    expect(resolveSessionProject(evidence({ records: [record("/work/stuff/acme-app")], ledgerLabels: ["acme-org/acme-tools"] }), known).category).toBe("ambiguous_evidence");
  });
  test("categories for no evidence", () => {
    expect(resolveSessionProject(evidence({}), known).category).toBe("no_session_record");
    expect(resolveSessionProject(evidence({ records: [record(null)] }), known).category).toBe("no_folder_evidence");
    expect(resolveSessionProject(evidence({ records: [record("/home/fixture-user")] }), known).category).toBe("folder_not_attributable");
  });
});
