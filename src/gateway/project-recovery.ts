import { contextOfKnown } from "../shared/project-context.ts";
import { validProjectLabel } from "../shared/project-label.ts";
import { deriveSessionProjectKey } from "./historical-ingest.ts";
import { decodeProjectKey, labelFromCwd } from "./transcript-project.ts";

/**
 * Recovery of the project of historical usage rows from STORED evidence only (Astra loop 6, part 2). Pure functions: the database
 * pass is `project-recovery-pg.ts`. A session gets a label only when every piece of evidence of its OWN that names a project names the
 * SAME one. Two labels are ambiguous and give none. Nothing is guessed:
 *  - the evidence of one session never mixes accounts or tools (the caller loads it for one provider, one identity and one session id);
 *  - the parent session can contradict a label but can never give one (no uncorroborated parent fallback);
 *  - a folder name alone never gives a label (no weak "owner of a repository name" tier);
 *  - the ledger rows of this recovery and of the historical ingest are never evidence (the caller reads live rows only).
 */

export type RecoveryCategory =
  | "recovered"
  | "ambiguous_evidence"
  | "no_session_record"
  | "no_folder_evidence"
  | "folder_not_attributable"
  /** Only the parent session names a project. The session itself names none, so nothing is given. */
  | "parent_uncorroborated";

/** Where the label came from: kept in the provenance of every written row. */
export type EvidenceSource = "record" | "path" | "transcript" | "ledger" | "parent";

export interface SessionRecordEvidence {
  kind: string;
  project: string | null;
  cwd: string | null;
  paths: ReadonlyArray<{ root: string | null; relPath: string | null }>;
}

export interface SessionEvidence {
  kind: string;
  /** Records of the session itself (every generation and copy of the SAME provider and identity). */
  records: readonly SessionRecordEvidence[];
  /** Records of the parent session (`parent_ref`, same provider and identity). Contradicts only. */
  parents: ReadonlyArray<{ project: string | null; cwd: string | null }>;
  transcripts: ReadonlyArray<{ detectedProject: string | null; projectKey: string | null }>;
  /** Distinct labels of the LIVE ledger rows of the same provider, identity and session. Never historical rows. */
  ledgerLabels: readonly string[];
}

export interface SessionResolution {
  category: RecoveryCategory;
  label?: string;
  /** The kinds of evidence that named the label (only for `recovered`). */
  sources?: EvidenceSource[];
}

/**
 * A `project` stored on a session record is an inferred label (older indexers read it from the folder path). It counts only when it is
 * plausible AND its owner is one that an explicit source names, so a folder name that looks like `org/repo` never becomes a project.
 */
export function storedProjectLabel(raw: string | null, known: Iterable<string>): string | undefined {
  const context = contextOfKnown(known);
  const label = validProjectLabel(raw, context);
  // No evidence yet (fresh DB: no live headers, no canonical folders): the plausibility check alone decides.
  if (label === undefined || context === undefined || context.knownOrgs.size === 0) return label;
  return context.knownOrgs.has(label.split("/")[0]!) ? label : undefined;
}

const clean = (v: string | null | undefined): string => (typeof v === "string" ? v.trim() : "");

/**
 * Both stored metadata and the working folder can name a project. Keep both for the conflict check.
 * Disable the shared learned-folder index so another account's folder cannot decide this session.
 */
export function labelsOfRecord(row: { project: string | null; cwd: string | null }, known: string[]): Array<string | undefined> {
  const cwd = clean(row.cwd);
  return [storedProjectLabel(row.project, known), cwd === "" ? undefined : labelFromCwd(cwd, known, { learned: false })];
}

/** Decides one session. `known` is the list from `loadProjectKnowledge` (the explicit evidence is attached to it). */
export function resolveSessionProject(ev: SessionEvidence, known: string[], previewNested = false): SessionResolution {
  const context = contextOfKnown(known);
  const own = new Map<string, Set<EvidenceSource>>();
  const add = (label: string | null | undefined, source: EvidenceSource): void => {
    if (!label) return;
    const set = own.get(label) ?? new Set<EvidenceSource>();
    set.add(source);
    own.set(label, set);
  };

  let hasFolderEvidence = false;
  for (const rec of ev.records) {
    for (const label of labelsOfRecord(rec, known)) add(label, "record");
    if (clean(rec.project) !== "" || clean(rec.cwd) !== "") hasFolderEvidence = true;
    for (const path of rec.paths) {
      // A storage path counts only through its Claude project folder key (the encoded working folder). The storage root and the file name are
      // places of the archive, not of the work, so they never name a project.
      const key = deriveSessionProjectKey(rec.kind, path.relPath, path.root, previewNested);
      if (key !== "_") {
        add(decodeProjectKey(key, known, { learned: false }), "path");
        hasFolderEvidence = true;
      }
    }
  }
  for (const t of ev.transcripts) {
    add(storedProjectLabel(t.detectedProject, known), "transcript");
    const key = clean(t.projectKey);
    if (key !== "" && key !== "_") {
      add(decodeProjectKey(key, known, { learned: false }), "transcript");
      hasFolderEvidence = true;
    }
    if (clean(t.detectedProject) !== "") hasFolderEvidence = true;
  }
  for (const raw of ev.ledgerLabels) {
    add(validProjectLabel(raw, context), "ledger");
    hasFolderEvidence = true;
  }
  const parentLabels = new Set<string>();
  for (const parent of ev.parents) {
    for (const label of labelsOfRecord(parent, known)) if (label) parentLabels.add(label);
    if (clean(parent.project) !== "" || clean(parent.cwd) !== "") hasFolderEvidence = true;
  }

  if (own.size > 1) return { category: "ambiguous_evidence" };
  if (own.size === 1) {
    const [label, sources] = [...own][0]!;
    // A parent that names another repository contradicts the session: ambiguous. A parent that agrees only adds its name to the sources.
    for (const p of parentLabels) if (p !== label) return { category: "ambiguous_evidence" };
    const all = new Set(sources);
    if (parentLabels.size > 0) all.add("parent");
    return { category: "recovered", label, sources: [...all].sort() };
  }
  if (parentLabels.size > 0) return { category: "parent_uncorroborated" };
  if (ev.records.length === 0 && ev.transcripts.length === 0 && ev.parents.length === 0 && ev.ledgerLabels.length === 0) {
    return { category: "no_session_record" };
  }
  return { category: hasFolderEvidence ? "folder_not_attributable" : "no_folder_evidence" };
}

/** Categories that recover a label. */
export const isRecovered = (c: RecoveryCategory): boolean => c === "recovered";

/** The tools whose historical `tr:` keys carry the session id as the first segment after the identity. Pi is not one: its key has another shape. */
export const KEY_PROOF_TOOLS = ["claude", "codex", "kimi", "gemini", "subq"] as const;

/**
 * The session id that a historical `tr:` key names for one row, or null. The key is `tr:<provider>:<identity>:<session>:<rest>` for the
 * tools in `KEY_PROOF_TOOLS` (`createClaudeExtractor`, `createCodexExtractor`, `createKimiExtractor`, `createGenericJsonlExtractor`). The
 * prefix must equal the row's OWN provider and identity exactly, so a key of another account or tool, a Pi key (`tr:pi:<provider>:...`)
 * or a key with no session segment gives null. The database pass computes the same value in SQL (`DERIVED_KEY_SQL`); tests pin both.
 */
export function sessionFromHistoricalKey(provider: string, identity: string, historicalKey: string | null | undefined): string | null {
  if (!(KEY_PROOF_TOOLS as readonly string[]).includes(provider) || identity === "" || typeof historicalKey !== "string") return null;
  const prefix = `tr:${provider}:${identity}:`;
  if (!historicalKey.startsWith(prefix)) return null;
  const rest = historicalKey.slice(prefix.length);
  const end = rest.indexOf(":");
  if (end < 0 || end === rest.length - 1) return null;
  const session = rest.slice(0, end);
  const pattern = provider === "claude" ? CLAUDE_SESSION_SQL : SAFE_SESSION_SQL;
  return new RegExp(pattern, "u").test(session) ? session : null;
}

const SESSION_SEGMENT = "[A-Za-z0-9][A-Za-z0-9_.-]{5,127}";
export const SAFE_SESSION_SQL = `^${SESSION_SEGMENT}$`;
// Both archives use claudeRefsFromPath, which also emits short agent IDs such as a1.
const CLAUDE_AGENT_SEGMENT = "[A-Za-z0-9][A-Za-z0-9_.-]{0,127}";
export const CLAUDE_SESSION_SQL = `^${SESSION_SEGMENT}(/${CLAUDE_AGENT_SEGMENT})?$`;
