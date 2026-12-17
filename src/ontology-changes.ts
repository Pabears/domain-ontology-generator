import type { Database } from "bun:sqlite";
import { relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v4";
import { sha } from "./backend-contract";
import {
  commitChange, getChangeStatus, openChangeObservation, proposalWithdrawalReceipt, startChange,
  withdrawChange, type ProposalWithdrawalReceipt,
} from "./ontology-change-state";
import { modelRelationships, readOntologyImport } from "./ontology-imports";
import { assertOntologySourceSetExtends, freezeOntologySourceSet, verifyFrozenOntologySourceSet } from "./ontology-source-set";
import { ontologyCandidateSchema } from "./ontology-candidate";
import { ontologyUnknownsSchema } from "./ontology-unknowns";
import { canonicalRoot, existingRevisionDir, jobName, loadJson, ontologyChangeArtifactDir, saveJson, scopedJob } from "./project-artifacts";
import { projectJsonReferenceSchema } from "./project-json";
import { digest, ledgerPath, ontologyChangeTransaction, readOntologyChangeLedger } from "./work-orders";
import { assertProjectDataPath } from "./project-data-path";
import type { DomainModel } from "./tier0/v3";
import { verifyProposalQuality } from "./ontology-proposal-quality";
import {
  architectureParentDigest, architectureParentSourceSet, assertArchitectureWithdrawalParent, checkArchitectureParent,
  prepareArchitecturePublication, publishArchitectureChange,
} from "./ontology-publication";
import { assertProposalLedger, bindArchitectureParent, projectProposalLedger, proposalBinding } from "./ontology-proposal-binding";

const projectRoot = z.string().min(1);
const changeId = z.string().regex(jobName);
export const startOntologyChangeSchema = z.strictObject({
  root: projectRoot,
  changeId,
  requirements: z.string().min(1).max(512 * 1024).regex(/\S/),
  baseImportSha: sha.optional(),
  baseSourceSet: projectJsonReferenceSchema.optional(),
  sourceSet: projectJsonReferenceSchema.optional(),
});
export const withdrawOntologyProposalSchema = z.strictObject({
  root: projectRoot,
  changeId,
  reason: z.string().regex(/\S/),
  expectedWorkingImportSha: sha,
  expectedSeq: z.number().int().nonnegative().safe(),
});
export const restartOntologyProposalSchema = withdrawOntologyProposalSchema.extend({
  newChangeId: changeId,
  requirements: startOntologyChangeSchema.shape.requirements,
  sourceSet: projectJsonReferenceSchema.optional(),
});
export const ontologyChangeStatusSchema = z.strictObject({ root: projectRoot, changeId: changeId.optional() });
export const commitOntologyChangeSchema = z.strictObject({ root: projectRoot, changeId });
export const diffOntologySchema = z.strictObject({
  root: projectRoot, fromImportSha: sha, toImportSha: sha,
  offset: z.number().int().nonnegative().safe().default(0),
  limit: z.number().int().min(1).max(50).default(20),
});

function summarizeChange(db: Database, project: string, status: ReturnType<typeof getChangeStatus>) {
  const active = getChangeStatus(db, project).change;
  const binding = status.change && proposalBinding(db, project, status.change.changeId);
  const editable = active?.state === "open" && (active.changeId === status.change?.changeId
    ? binding : proposalBinding(db, project, active.changeId));
  const metadata = {
    editState: active?.state ?? "committed",
    commitPending: Boolean(editable && editable.frozenDiff && !editable.publication),
    architectureParent: binding?.parent ?? null,
    architectureSnapshot: binding?.publication ? JSON.parse(binding.publication) : null,
  };
  if (!status.change) return { ...status, ...metadata };
  const { requirements, ...bindings } = status.change;
  return {
    ...status, ...metadata,
    change: { ...bindings, requirementsSha256: digest(requirements), requirementsBytes: Buffer.byteLength(requirements) },
  };
}

export function startOntologyChange({
  root: rootPath, changeId, requirements, baseImportSha, baseSourceSet, sourceSet,
}: z.infer<typeof startOntologyChangeSchema>) {
  const root = canonicalRoot(rootPath);
  const project = digest(root);
  return ontologyChangeTransaction(root, db => {
    const status = getChangeStatus(db, project, changeId);
    const candidate = baseImportSha ?? status.change?.baseline.importSha ?? status.head?.importSha;
    if (!candidate) throw new Error("ONTOLOGY_CHANGE_BASELINE_REQUIRED: import the latest indexed architecture model or the project's initial baseline.");
    const previous = status.change?.baseline ?? status.head;
    let imported = readOntologyImport(root, candidate);
    // The Git snapshot and the applied working model have different path-bound import receipts.
    if (previous && candidate !== previous.importSha && /^snapshots\/\d+\/model\.json$/.test(imported.source.path)) {
      const ledgerModel = readOntologyImport(root, previous.importSha);
      if (isDeepStrictEqual(imported.model, ledgerModel.model)) imported = ledgerModel;
    }
    if (status.change && ((baseSourceSet && baseSourceSet.sha256 !== previous?.sourceSet?.sha256) ||
        (sourceSet && sourceSet.sha256 !== status.change.sourceSet?.sha256))) {
      throw new Error("ONTOLOGY_CHANGE_IDEMPOTENCY_CONFLICT");
    }
    if (status.head && !status.change && baseSourceSet && baseSourceSet.sha256 !== previous?.sourceSet?.sha256) {
      throw new Error("ONTOLOGY_CHANGE_BASE_CHANGED");
    }
    const binding = proposalBinding(db, project, changeId);
    if (binding) assertProposalLedger(db, root);
    if (!status.change && status.head?.changeId && !proposalBinding(db, project, status.head.changeId)) {
      // A historical formal release ledger can have a different lineage from snapshots/index.json.
      try { checkArchitectureParent(root, status.head.importSha); }
      catch (error) {
        if (!(error instanceof Error) || !error.message.startsWith("ONTOLOGY_ARCHITECTURE_BASE_MISMATCH")) throw error;
        throw new Error("ONTOLOGY_PROPOSAL_ARCHITECTURE_LEDGER_REQUIRED: keep the historical release ledger for queries. " +
          "Set DDD_ORDER_DB to a fresh project-local architecture ledger and import the latest indexed architecture model.");
      }
    }
    const parent = binding || status.change?.state === "committed" ? null : checkArchitectureParent(root, candidate, changeId);
    const archivedSources = parent !== null && !previous ? architectureParentSourceSet(root, parent) : undefined;
    if (archivedSources && baseSourceSet && baseSourceSet.sha256 !== archivedSources.sha256) {
      throw new Error("ONTOLOGY_ARCHITECTURE_BASE_SOURCES_MISMATCH");
    }
    const baselineReference = archivedSources ?? baseSourceSet;
    const baselineSources = previous ? previous.sourceSet : baselineReference && freezeOntologySourceSet(root, baselineReference);
    const sources = status.change ? status.change.sourceSet :
      sourceSet ? freezeOntologySourceSet(root, sourceSet) : baselineSources;
    assertOntologySourceSetExtends(root, baselineSources, sources);
    verifyFrozenOntologySourceSet(root, baselineSources);
    if (sources?.sha256 !== baselineSources?.sha256) verifyFrozenOntologySourceSet(root, sources);
    const opened = startChange(db, project, changeId, requirements, {
      importSha: imported.importSha, modelVersion: imported.model.version, contractSha: imported.contractSha,
      source: imported.source, ...(baselineSources && { sourceSet: baselineSources }),
    }, sources);
    if (parent !== null) {
      bindArchitectureParent(db, root, project, changeId, parent, architectureParentDigest(root, parent));
    }
    return summarizeChange(db, project, opened);
  });
}

export function ontologyChangeStatus({ root: rootPath, changeId }: z.infer<typeof ontologyChangeStatusSchema>) {
  const root = canonicalRoot(rootPath);
  const project = digest(root);
  const owner = projectProposalLedger(root);
  const summary = (db: Database) => {
    const result = summarizeChange(db, project, getChangeStatus(db, project, changeId));
    if (result.change?.state !== "open") return result;
    return { ...result, ...openChangeObservation(db, project, result.change.changeId) };
  };
  const current = readOntologyChangeLedger(root, summary, owner);
  if (owner && !current?.head) {
    throw new Error("ONTOLOGY_PROPOSAL_LEDGER_UNAVAILABLE: " + relative(root, owner));
  }
  if (owner && current && changeId && !current.change) {
    // An explicit historical ID may belong to the configured pre-proposal ledger.
    const archive = assertProjectDataPath(ledgerPath());
    if (archive !== owner && archive.startsWith(root + sep)) {
      const historical = readOntologyChangeLedger(root, summary, archive);
      if (historical?.change) return { ...historical, head: current.head, editState: current.editState,
        commitPending: current.commitPending };
    }
  }
  return current ??
    { head: null, change: null, workOrders: [], editState: "committed", commitPending: false, architectureParent: null, architectureSnapshot: null };
}

type Withdrawal = z.infer<typeof withdrawOntologyProposalSchema>;
type Restart = z.infer<typeof restartOntologyProposalSchema>;

function archiveOpenProposal(input: Withdrawal | Restart): ProposalWithdrawalReceipt {
  const { changeId, reason, expectedWorkingImportSha, expectedSeq } = input;
  const replacement = "newChangeId" in input ? input : undefined;
  const newChangeId = replacement?.newChangeId;
  if (changeId === newChangeId) throw new Error("ONTOLOGY_PROPOSAL_RESTART_SAME_ID");
  const root = canonicalRoot(input.root);
  const project = digest(root);
  const requestSha256 = digest(JSON.stringify({ ...input, root }));
  const operation = replacement ? "RESTART" : "WITHDRAWAL";
  return ontologyChangeTransaction(root, db => {
    const replay = proposalWithdrawalReceipt(db, project, changeId);
    if (replay) {
      assertProposalLedger(db, root);
      if (replay.requestSha256 !== requestSha256) throw new Error(`ONTOLOGY_PROPOSAL_${operation}_IDEMPOTENCY_CONFLICT`);
      return replay;
    }

    const { change, head } = getChangeStatus(db, project);
    if (!head || change?.changeId !== changeId || change.state !== "open") throw new Error("ONTOLOGY_CHANGE_NOT_OPEN");
    const binding = proposalBinding(db, project, changeId);
    if (binding?.root !== root) throw new Error("ONTOLOGY_PROPOSAL_BINDING_REQUIRED");
    assertProposalLedger(db, root);
    if (binding.frozenDiff || binding.publication) throw new Error("ONTOLOGY_PROPOSAL_COMMIT_IN_PROGRESS: retry the same commit.");
    if (newChangeId && getChangeStatus(db, project, newChangeId).change) throw new Error("ONTOLOGY_PROPOSAL_RESTART_ID_IN_USE");

    const observed = openChangeObservation(db, project, changeId);
    if (observed.workingImportSha !== expectedWorkingImportSha) throw new Error("ONTOLOGY_CHANGE_HEAD_CHANGED");
    if (observed.latestSeq !== expectedSeq) throw new Error(`ONTOLOGY_PROPOSAL_${operation}_SEQUENCE_CHANGED`);

    const { baseline } = change;
    const { parent, parentDigest } = binding;
    assertArchitectureWithdrawalParent(root, baseline.importSha, parent, parentDigest, changeId, newChangeId);
    verifyFrozenOntologySourceSet(root, baseline.sourceSet);
    const sourceSet = replacement?.sourceSet;
    const frozenSources = sourceSet ? freezeOntologySourceSet(root, sourceSet) : baseline.sourceSet;
    assertOntologySourceSetExtends(root, baseline.sourceSet, frozenSources);
    const receipt: ProposalWithdrawalReceipt = {
      schema: "dog.ontology-proposal-withdrawal/v1", project, changeId, reason,
      withdrawnAt: new Date().toISOString(), expectedWorkingImportSha, expectedSeq,
      publishedBaseline: { version: head.version, importSha: baseline.importSha,
        architectureParent: parent, architectureParentDigest: parentDigest },
      ...(replacement && { newChangeId: replacement.newChangeId, requirementsSha256: digest(replacement.requirements),
        ...(frozenSources && { sourceSet: frozenSources }) }),
      requestSha256,
    };
    withdrawChange(db, receipt);
    if (replacement) {
      startChange(db, project, replacement.newChangeId, replacement.requirements, baseline, frozenSources);
      bindArchitectureParent(db, root, project, replacement.newChangeId, parent, parentDigest);
    }
    return receipt;
  });
}

export function withdrawOntologyProposal(request: Withdrawal) {
  return archiveOpenProposal(withdrawOntologyProposalSchema.parse(request));
}

export function restartOntologyProposal(request: Restart) {
  return archiveOpenProposal(restartOntologyProposalSchema.parse(request));
}

function changesById<T extends { id: string }>(baseline: readonly T[], result: readonly T[]) {
  const before = new Map(baseline.map(item => [item.id, item]));
  const after = new Map(result.map(item => [item.id, item]));
  const added = result.filter(item => !before.has(item.id));
  const removed = baseline.filter(item => !after.has(item.id));
  const modified: { id: string; before: T; after: T }[] = [];
  for (const item of result) {
    const prior = before.get(item.id);
    if (prior && !isDeepStrictEqual(prior, item)) modified.push({ id: item.id, before: prior, after: item });
  }
  return { added, removed, modified };
}

function compareModels(before: DomainModel, after: DomainModel) {
  return {
    concepts: changesById(before.concepts, after.concepts),
    relationships: changesById(modelRelationships(before), modelRelationships(after)),
    machines: changesById(before.machines, after.machines),
  };
}

const detailKeys = new Set(["term", "kind", "context", "parent", "owner", "from", "to", "verb", "aggregate", "evidenceClass",
  "implementationStatus", "deploymentStatus"]);
function detail(item: { id: string }) {
  return Object.fromEntries(Object.entries(item).filter(([key]) => detailKeys.has(key)));
}

function changedFields(before: { id: string }, after: { id: string }) {
  const a = new Map(Object.entries(before));
  const b = new Map(Object.entries(after));
  return [...new Set([...a.keys(), ...b.keys()])].filter(key => !isDeepStrictEqual(a.get(key), b.get(key))).sort();
}

export function diffOntology({ root: rootPath, fromImportSha, toImportSha, offset, limit }: z.infer<typeof diffOntologySchema>) {
  const root = canonicalRoot(rootPath);
  const from = readOntologyImport(root, fromImportSha);
  const to = fromImportSha === toImportSha ? from : readOntologyImport(root, toImportSha);
  const diff = compareModels(from.model, to.model);
  const counts = Object.fromEntries(Object.entries(diff).map(([kind, delta]) => [kind, {
    added: delta.added.length, removed: delta.removed.length, modified: delta.modified.length,
  }]));
  const rows = Object.entries(diff).flatMap(([kind, delta]) => [
    ...delta.added.map(item => ({ kind, change: "added", id: item.id, after: detail(item) })),
    ...delta.removed.map(item => ({ kind, change: "removed", id: item.id, before: detail(item) })),
    ...delta.modified.map(item => ({ kind, change: "modified", id: item.id,
      before: detail(item.before), after: detail(item.after), changedFields: changedFields(item.before, item.after) })),
  ]);
  const items = rows.slice(offset, offset + limit);
  const page = () => ({
    project: from.project,
    from: { importSha: from.importSha, modelVersion: from.model.version, contractSha: from.contractSha },
    to: { importSha: to.importSha, modelVersion: to.model.version, contractSha: to.contractSha },
    counts, total: rows.length, offset, nextOffset: offset + items.length < rows.length ? offset + items.length : null, items,
  });
  while (items.length > 1 && Buffer.byteLength(JSON.stringify(page())) > 16 * 1024) items.pop();
  return page();
}

function verifiedCommit(db: Database, root: string, project: string, changeId: string) {
  const result = commitChange(db, project, changeId, details => {
    const before = readOntologyImport(root, details.baseline.importSha);
    const after = readOntologyImport(root, details.head.importSha);
    verifyProposalQuality(db, root, project, after.model, details.applications);
    const reviewedUnknowns = details.applications.map(application => {
      const row = db.query<{ data: string }, [string, number]>(
        "SELECT data FROM order_events WHERE id=? AND revision=? AND kind='candidate_ready' ORDER BY seq DESC LIMIT 1"
      ).get(scopedJob(project, application.job), application.revision);
      const event = z.object({ candidate: z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/) }) })
        .parse(JSON.parse(row?.data ?? 'null'));
      const artifactSha = event.candidate.sha256;
      const candidate = ontologyCandidateSchema.parse(loadJson(
        existingRevisionDir(root, scopedJob(project, application.job), application.revision), 'candidate',
        { file: `candidate-${artifactSha}.json`, sha256: artifactSha }));
      if (candidate.sha256 !== application.candidateSha) throw new Error('ONTOLOGY_UNKNOWN_CANDIDATE_BINDING_MISMATCH');
      return { job: application.job, revision: application.revision, candidateArtifactSha: artifactSha,
        items: ontologyUnknownsSchema.parse(candidate.unknowns ?? []) };
    });
    const diff = {
      schema: "dog.ontology-change-diff/v1",
      project, changeId, requirements: details.requirements,
      baseline: details.baseline, result: details.head, applications: details.applications, reviewedUnknowns,
      ...compareModels(before.model, after.model),
    };
    return saveJson(ontologyChangeArtifactDir(root), "ontology-change-diff", JSON.stringify(diff));
  });
  const change = result.change;
  if (!change?.snapshot || !change.diff) throw new Error("ONTOLOGY_CHANGE_RECEIPT_MISSING");
  const diff = loadJson(ontologyChangeArtifactDir(root, false), "ontology-change-diff", change.diff);
  if (diff?.schema !== "dog.ontology-change-diff/v1" || diff.project !== project || diff.changeId !== changeId ||
      diff.baseline?.importSha !== change.baseline.importSha || diff.result?.importSha !== change.snapshot.importSha ||
      !isDeepStrictEqual(diff.baseline.sourceSet, change.baseline.sourceSet) ||
      !isDeepStrictEqual(diff.result.sourceSet, change.snapshot.sourceSet)) {
    throw new Error("ONTOLOGY_CHANGE_DIFF_BINDING_MISMATCH");
  }
  verifyFrozenOntologySourceSet(root, change.baseline.sourceSet);
  if (change.snapshot.sourceSet?.sha256 !== change.baseline.sourceSet?.sha256) {
    verifyFrozenOntologySourceSet(root, change.snapshot.sourceSet);
  }
  const publication = {
    changeId, baseImportSha: change.baseline.importSha, importSha: change.snapshot.importSha,
    diff: change.diff, baseSourceSet: change.baseline.sourceSet, sourceSet: change.sourceSet,
    workOrders: result.workOrders,
  };
  return { result, publication };
}

export function commitOntologyChange({ root: rootPath, changeId }: z.infer<typeof commitOntologyChangeSchema>) {
  const root = canonicalRoot(rootPath);
  const project = digest(root);

  // Freeze the exact validated chain before writing across the filesystem/SQLite boundary.
  // If the process exits mid-publication, only a replay of this commit may complete it.
  ontologyChangeTransaction(root, db => {
    const binding = proposalBinding(db, project, changeId);
    if (!binding) {
      if (getChangeStatus(db, project, changeId).change?.state === "open") {
        throw new Error("ONTOLOGY_PROPOSAL_BINDING_REQUIRED: reopen the proposal to verify its architecture parent.");
      }
      return;
    }
    assertProposalLedger(db, root);
    if (binding.frozenDiff) return;
    db.exec("SAVEPOINT validate_proposal");
    const { publication } = verifiedCommit(db, root, project, changeId);
    prepareArchitecturePublication(root, { ...publication, parent: binding.parent, parentDigest: binding.parentDigest });
    db.exec("ROLLBACK TO validate_proposal; RELEASE validate_proposal");
    db.run("UPDATE ontology_architecture_proposals SET frozen_diff=? WHERE project=? AND change_id=?",
      [publication.diff.sha256, project, changeId]);
  });
  return ontologyChangeTransaction(root, db => {
    const { result, publication } = verifiedCommit(db, root, project, changeId);
    const binding = proposalBinding(db, project, changeId);
    if (binding) {
      if (publication.diff.sha256 !== binding.frozenDiff) throw new Error("ONTOLOGY_PROPOSAL_FROZEN_DIFF_CHANGED");
      const snapshot = publishArchitectureChange(root, { ...publication, parent: binding.parent, parentDigest: binding.parentDigest });
      db.run("UPDATE ontology_architecture_proposals SET publication=? WHERE project=? AND change_id=?",
        [JSON.stringify(snapshot), project, changeId]);
    }
    return summarizeChange(db, project, result);
  });
}
