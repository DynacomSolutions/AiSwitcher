import { contextOfKnown, labelFromUniqueOwnerFolder } from "../shared/project-context.ts";
import { validProjectLabel } from "../shared/project-label.ts";
import { deriveSessionProjectKey } from "./historical-ingest.ts";
import { labelOfSessionPath, labelOfSessionRow, storedProjectLabel } from "./historical-ingest-pg.ts";
import { decodeProjectKey, labelFromCwd } from "./transcript-project.ts";

/**
 * Recovery of the project of historical usage rows from STORED evidence only (Astra loop 6, part 2). Pure functions: the database
 * pass is `project-recovery-pg.ts`. A session gets a label only when every piece of evidence that names a project names the SAME one.
 * Two labels are ambiguous and give none. Nothing is guessed, and no label is invented from a name that no explicit source knows.
 */

export type RecoveryCategory =
  | "recovered"
  /** Recovered only through the unique-owner folder tier (`labelFromUniqueOwnerFolder`): reported apart so it can be audited. */
  | "recovered_unique_owner"
  | "ambiguous_evidence"
  | "no_session_record"
  | "no_folder_evidence"
  | "folder_not_attributable"
  /** A historical row of a transcript with no session id. */
  | "no_session_key"
  /** A host-history residual (`hh:`): the host snapshot carries no project and no session. */
  | "host_history_only";

export interface SessionRecordEvidence {
  kind: string;
  project: string | null;
  cwd: string | null;
  paths: ReadonlyArray<{ root: string | null; relPath: string | null }>;
}

export interface SessionEvidence {
  kind: string;
  /** Records of the session itself (every generation and copy). */
  records: readonly SessionRecordEvidence[];
  /** Records of the parent session (`parent_ref`). */
  parents: ReadonlyArray<{ project: string | null; cwd: string | null }>;
  transcripts: ReadonlyArray<{ detectedProject: string | null; projectKey: string | null }>;
  /** Distinct labels of other ledger rows of the same session. */
  ledgerLabels: readonly string[];
}

export interface SessionResolution {
  category: RecoveryCategory;
  label?: string;
}

const clean = (v: string | null | undefined): string => (typeof v === "string" ? v.trim() : "");

/** Decides one session. `known` is the list from `loadProjectKnowledge` (the explicit evidence is attached to it). */
export function resolveSessionProject(ev: SessionEvidence, known: string[]): SessionResolution {
  const context = contextOfKnown(known);
  const strong = new Set<string>();
  const weak = new Set<string>();

  const folderLabel = (cwd: string): void => {
    const hit = labelFromCwd(cwd, known);
    if (hit !== undefined) {
      strong.add(hit);
      return;
    }
    const owner = labelFromUniqueOwnerFolder(cwd, context);
    if (owner !== undefined) weak.add(owner);
  };

  let hasFolderEvidence = false;
  for (const rec of ev.records) {
    const direct = storedProjectLabel(rec.project, known);
    if (direct !== undefined) strong.add(direct);
    const cwd = clean(rec.cwd);
    if (cwd !== "") folderLabel(cwd);
    const viaRow = labelOfSessionRow({ project: rec.project, cwd: rec.cwd }, known);
    if (viaRow) strong.add(viaRow);
    for (const path of rec.paths) {
      const viaPath = labelOfSessionPath(rec.kind, path.root, path.relPath, known);
      if (viaPath) strong.add(viaPath);
      // A storage path is folder evidence only when it names a project folder (a Claude project key); a bare file name does not.
      if (deriveSessionProjectKey(rec.kind, path.relPath) !== "_") hasFolderEvidence = true;
    }
    if (clean(rec.project) !== "" || cwd !== "") hasFolderEvidence = true;
  }
  for (const parent of ev.parents) {
    const viaRow = labelOfSessionRow(parent, known);
    if (viaRow) strong.add(viaRow);
    if (clean(parent.project) !== "" || clean(parent.cwd) !== "") hasFolderEvidence = true;
  }
  for (const t of ev.transcripts) {
    const detected = storedProjectLabel(t.detectedProject, known);
    if (detected !== undefined) strong.add(detected);
    const key = clean(t.projectKey);
    if (key !== "" && key !== "_") {
      const decoded = decodeProjectKey(key, known);
      if (decoded !== undefined) strong.add(decoded);
      hasFolderEvidence = true;
    }
    if (clean(t.detectedProject) !== "") hasFolderEvidence = true;
  }
  for (const raw of ev.ledgerLabels) {
    const label = validProjectLabel(raw, context);
    if (label !== undefined) strong.add(label);
    hasFolderEvidence = true;
  }

  if (strong.size > 1) return { category: "ambiguous_evidence" };
  if (strong.size === 1) {
    const label = [...strong][0]!;
    // A weaker tier that names another repository contradicts the stronger one.
    for (const w of weak) if (w !== label) return { category: "ambiguous_evidence" };
    return { category: "recovered", label };
  }
  if (weak.size > 1) return { category: "ambiguous_evidence" };
  if (weak.size === 1) return { category: "recovered_unique_owner", label: [...weak][0]! };
  if (ev.records.length === 0 && ev.transcripts.length === 0 && ev.parents.length === 0 && ev.ledgerLabels.length === 0) {
    return { category: "no_session_record" };
  }
  return { category: hasFolderEvidence ? "folder_not_attributable" : "no_folder_evidence" };
}

/** Categories that recover a label. */
export const isRecovered = (c: RecoveryCategory): boolean => c === "recovered" || c === "recovered_unique_owner";
