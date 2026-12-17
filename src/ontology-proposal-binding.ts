import type { Database } from "bun:sqlite";
import { linkSync, lstatSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { ontologyChangeArtifactDir } from "./project-artifacts";

interface ProposalBinding {
  root: string;
  parent: number;
  parentDigest: string | null;
  frozenDiff: string | null;
  publication: string | null;
}

function hasBindings(db: Database) {
  return db.query("SELECT 1 FROM sqlite_schema WHERE name='ontology_architecture_proposals' AND type='table'").get();
}

export function projectProposalLedger(root: string): string | undefined {
  let dir: string;
  try { dir = ontologyChangeArtifactDir(root, false); }
  catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
  const path = join(dir, "proposal-ledger.json");
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return;
  if (!stat.isFile()) throw new Error("ONTOLOGY_PROPOSAL_LEDGER_BINDING_INVALID");
  const { ledger } = JSON.parse(readFileSync(path, "utf8"));
  if (typeof ledger !== "string" || !ledger || isAbsolute(ledger) || ledger === ".." ||
      ledger.startsWith(".." + sep) || relative(root, join(root, ledger)) !== ledger) {
    throw new Error("ONTOLOGY_PROPOSAL_LEDGER_BINDING_INVALID");
  }
  return join(root, ledger);
}

export function proposalBinding(db: Database, project: string, changeId: string) {
  if (!hasBindings(db)) return null;
  return db.query<ProposalBinding, [string, string]>(
    "SELECT root, parent, parent_digest AS parentDigest, frozen_diff AS frozenDiff, publication FROM ontology_architecture_proposals WHERE project=? AND change_id=?",
  ).get(project, changeId);
}

function ledgerOwner(root: string, db: Database, claim: boolean) {
  const dir = ontologyChangeArtifactDir(root, claim);
  const path = join(dir, "proposal-ledger.json");
  const file = db.query<{ file: string }, []>("SELECT file FROM pragma_database_list WHERE name='main'").get()!.file;
  const content = JSON.stringify({ ledger: relative(root, file) });
  if (claim) {
    const tmp = join(dir, ".ledger-" + crypto.randomUUID());
    writeFileSync(tmp, content, { flag: "wx", mode: 0o600 });
    try {
      try { linkSync(tmp, path); }
      catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e; }
    } finally { unlinkSync(tmp); }
  }
  if (!lstatSync(path).isFile() || readFileSync(path, "utf8") !== content) {
    throw new Error("ONTOLOGY_PROPOSAL_LEDGER_MISMATCH: use the project ledger that owns this ontology.");
  }
}

export function bindArchitectureParent(db: Database, root: string, project: string, changeId: string, parent: number, parentDigest: string | null) {
  db.exec(`CREATE TABLE IF NOT EXISTS ontology_architecture_proposals (
    project TEXT NOT NULL, change_id TEXT NOT NULL, root TEXT NOT NULL, parent INTEGER NOT NULL,
    parent_digest TEXT, frozen_diff TEXT, publication TEXT, PRIMARY KEY (project, change_id),
    FOREIGN KEY(project, change_id) REFERENCES ontology_change_rounds(project, change_id)
  )`);
  db.run("INSERT INTO ontology_architecture_proposals(project,change_id,root,parent,parent_digest) VALUES(?,?,?,?,?)",
    [project, changeId, root, parent, parentDigest]);
  ledgerOwner(root, db, true);
}

export function assertProposalEditable(db: Database, project: string, changeId: string) {
  const binding = proposalBinding(db, project, changeId);
  if (!binding) throw new Error("ONTOLOGY_PROPOSAL_BINDING_REQUIRED: open the existing proposal to bind its architecture parent.");
  assertProposalLedger(db, binding.root);
  if (binding.frozenDiff) throw new Error("ONTOLOGY_PROPOSAL_COMMIT_IN_PROGRESS: retry the same commit.");
}

export function assertProposalLedger(db: Database, root: string) {
  ledgerOwner(root, db, false);
}
