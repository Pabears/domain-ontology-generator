import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decideNativeOntology, prepareNativeOntology, readNativeOntologyReview,
  recordNativeOntologyReview, submitNativeOntologyCandidate,
} from "../src/native-ontology";
import { applyOntologyPatch, recoverOntologyApply } from "../src/ontology-apply";
import {
  commitOntologyChange, ontologyChangeStatus, restartOntologyProposal, startOntologyChange, withdrawOntologyProposal,
} from "../src/ontology-changes";
import { importOntology } from "../src/ontology-imports";
import { ontologyChangeArtifactDir, ontologyImportDir, scopedJob } from "../src/project-artifacts";
import { digest, readOrders } from "../src/work-orders";

function inProject(testProject: (root: string, ledger: string) => void) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dog-proposal-restart-")));
  const ledger = join(root, "orders.sqlite");
  const prior = process.env.DDD_ORDER_DB;
  process.env.DDD_ORDER_DB = ledger;
  try { testProject(root, ledger); }
  finally {
    if (prior === undefined) delete process.env.DDD_ORDER_DB;
    else process.env.DDD_ORDER_DB = prior;
    rmSync(root, { recursive: true, force: true });
  }
}

function fixtureImport(root: string) {
  writeFileSync(join(root, "base.json"), JSON.stringify({
    sdk: "dog.tier0/v3", version: "authority/0", machines: [], concepts: [
      { id: "domain", kind: "context", term: "Domain" },
      { id: "registry", kind: "entity", context: "domain", term: "Registry" },
      { id: "partner", kind: "entity", context: "domain", term: "Partner" },
      { id: "catalog", kind: "entity", context: "domain", term: "Catalog" },
    ],
  }));
  return importOntology(root, "base.json");
}

function reference(root: string, path: string, value: unknown) {
  const bytes = JSON.stringify(value);
  writeFileSync(join(root, path), bytes);
  return { path, sha256: digest(bytes) };
}

function sourceReference(root: string, id: string, retained: readonly string[] = []) {
  const evidence = reference(root, id + "-evidence.json", {
    sources: Object.fromEntries([...retained, id].map(sourceId => [sourceId, {}])),
  });
  return reference(root, id + "-sources.json", { schema: "dog.ontology-source-set/v1", evidence, code: [] });
}

type Reference = { path: string; sha256: string };

function approve(
  root: string, changeId: string, job: string, from: string, to: string,
  baseImportSha: string, nextVersion: string, qualitySuite?: Reference,
) {
  const prepared = prepareNativeOntology(root, {
    id: job, prd: "Clarify the direction of this relationship.", changeId, qualitySuite,
    ontologyPatch: { entityId: from, baseImportSha, nextVersion },
  });
  const { project, revision } = prepared;
  const scope = { project, job, revision };
  const ready = submitNativeOntologyCandidate(scope, {
    expectedSeq: prepared.seq, idempotencyKey: job + "-candidate", inputSha: prepared.inputSha, author: "author",
    proposal: { concepts: [], relationships: [{ id: job + "Reads", from, to, verb: "reads", evidenceClass: null }], unknowns: [] },
  });
  const binding = { candidateSha: ready.candidateSha, candidateArtifactSha: ready.candidateArtifactSha };
  const review = recordNativeOntologyReview(scope, {
    ...binding, expectedSeq: ready.seq, idempotencyKey: job + "-review", reviewer: "peer",
    verdict: "ready_for_human_review", evidence: "Checked the stated direction.",
  });
  const approval = decideNativeOntology(scope, {
    ...binding, expectedSeq: review.seq, reviewSeq: review.seq, idempotencyKey: job + "-decide",
    reviewer: "publisher", decision: "approve", evidence: "Approved the reviewed candidate.",
  });
  const request = { expectedSeq: approval.seq, idempotencyKey: job + "-apply", candidateSha: ready.candidateSha,
    expectedHeadImportSha: baseImportSha, nextVersion };
  const id = scopedJob(project, job);
  return { scope, id, request, apply: () => applyOntologyPatch(id, revision, request) };
}

function fileHashes(directory: string) {
  return Object.fromEntries(readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => {
      const path = join(entry.parentPath, entry.name);
      return [path, digest(readFileSync(path))];
    }));
}

test("restart preserves conflicted orders and publishes replacement orders from the verified architecture parent", () => {
  inProject((root, ledger) => {
    const initial = fixtureImport(root);
    const publishedSources = sourceReference(root, "published");
    const oldSources = sourceReference(root, "obsolete", ["published"]);
    const newSources = sourceReference(root, "updated", ["published"]);
    startOntologyChange({ root, changeId: "PARENT", requirements: "Publish catalog access.", sourceSet: publishedSources,
      baseImportSha: initial.importSha });
    const parent = approve(root, "PARENT", "seed", "catalog", "registry", initial.importSha, "authority/1").apply();
    commitOntologyChange({ root, changeId: "PARENT" });
    const indexPath = join(root, "snapshots", "index.json");
    const publishedIndex = readFileSync(indexPath, "utf8");

    const changeId = "CONFLICTED";
    const oldOpen = startOntologyChange({ root, changeId, requirements: "Record registry authority.", sourceSet: oldSources });
    const quality = {
      schema: "dog.ontology-quality/v1", id: "authority", cases: [{
        id: "partnerRights", question: "May a partner read the registry?", sources: ["Authority agreement"],
        checks: [{ kind: "forbiddenRelationship", from: "partner", to: "registry" }],
      }],
    };
    const oldQuality = reference(root, "old-quality.json", quality);
    const first = approve(root, changeId, "declared", "registry", "partner", parent.snapshot.importSha, "authority/2", oldQuality);
    const appliedFirst = first.apply();
    const conflict = approve(root, changeId, "conflicting", "partner", "registry", appliedFirst.snapshot.importSha, "authority/3");
    const discardedHead = conflict.apply();
    rmSync(join(root, oldQuality.path));
    expect(() => commitOntologyChange({ root, changeId })).toThrow("partnerRights/forbiddenRelationshipPresent");
    expect(readFileSync(indexPath, "utf8")).toBe(publishedIndex);

    const pending = approve(root, changeId, "pending", "catalog", "partner", discardedHead.snapshot.importSha, "authority/4");
    const oldOrders = [first, conflict, pending];
    const immutableOrders = oldOrders.map(order => readOrders(order.id));
    const oldReview = readNativeOntologyReview(first.scope);
    const jobFiles = fileHashes(join(root, ".ddd_codegen", "jobs"));
    const changeFiles = fileHashes(ontologyChangeArtifactDir(root));
    const request = {
      root, changeId, newChangeId: "REPLACEMENT", reason: "Frozen conclusions conflict.",
      requirements: "Use the reconciled authority contract.", sourceSet: newSources,
      expectedWorkingImportSha: discardedHead.snapshot.importSha, expectedSeq: pending.request.expectedSeq,
    };
    const beforeRestart = ontologyChangeStatus({ root });
    expect(beforeRestart).toMatchObject({ change: { changeId }, workingImportSha: request.expectedWorkingImportSha, latestSeq: request.expectedSeq });
    expect(() => restartOntologyProposal({ ...request, newChangeId: changeId })).toThrow("ONTOLOGY_PROPOSAL_RESTART_SAME_ID");
    expect(() => restartOntologyProposal({ ...request, changeId: "WRONG" })).toThrow("ONTOLOGY_CHANGE_NOT_OPEN");
    expect(() => restartOntologyProposal({ ...request, changeId: "PARENT" })).toThrow("ONTOLOGY_CHANGE_NOT_OPEN");
    expect(() => restartOntologyProposal({ ...request, newChangeId: "PARENT" })).toThrow("ONTOLOGY_PROPOSAL_RESTART_ID_IN_USE");
    expect(() => restartOntologyProposal({ ...request, expectedSeq: discardedHead.seq })).toThrow("ONTOLOGY_PROPOSAL_RESTART_SEQUENCE_CHANGED");
    expect(() => restartOntologyProposal({ ...request, expectedWorkingImportSha: parent.snapshot.importSha })).toThrow("ONTOLOGY_CHANGE_HEAD_CHANGED");
    const alteredIndex = JSON.parse(publishedIndex);
    alteredIndex.versions[1].meaning = "Edited indexed parent";
    writeFileSync(indexPath, JSON.stringify(alteredIndex));
    expect(() => restartOntologyProposal(request)).toThrow("ONTOLOGY_ARCHITECTURE_PARENT_CHANGED");
    writeFileSync(indexPath, publishedIndex);

    const fault = new Database(ledger);
    try {
      fault.exec(`CREATE TRIGGER fail_restart BEFORE INSERT ON ontology_architecture_proposals
        WHEN NEW.change_id = 'REPLACEMENT'
        BEGIN SELECT RAISE(ABORT, 'test: binding failed'); END`);
      expect(() => restartOntologyProposal(request)).toThrow("test: binding failed");
      expect(ontologyChangeStatus({ root })).toEqual(beforeRestart);
      expect(ontologyChangeStatus({ root, changeId: request.newChangeId }).change).toBeNull();
      expect(fault.query("SELECT name FROM sqlite_schema WHERE name='ontology_proposal_withdrawals'").get()).toBeNull();
      fault.exec("DROP TRIGGER fail_restart");
    } finally { fault.close(); }

    const receipt = restartOntologyProposal(request);
    expect(receipt).toMatchObject({
      changeId, newChangeId: request.newChangeId, reason: request.reason,
      expectedWorkingImportSha: request.expectedWorkingImportSha, expectedSeq: request.expectedSeq,
      publishedBaseline: { importSha: parent.snapshot.importSha, version: 1, architectureParent: 1, architectureParentDigest: expect.any(String) },
      sourceSet: { sha256: newSources.sha256 }, requirementsSha256: digest(request.requirements),
    });
    expect(restartOntologyProposal(request)).toEqual(receipt);
    for (const changed of [{ requirements: "Different requirement" }, { reason: "Different reason" },
      { sourceSet: oldSources }, { expectedSeq: discardedHead.seq }, { expectedWorkingImportSha: parent.snapshot.importSha }]) {
      expect(() => restartOntologyProposal({ ...request, ...changed })).toThrow("ONTOLOGY_PROPOSAL_RESTART_IDEMPOTENCY_CONFLICT");
    }
    expect(readFileSync(indexPath, "utf8")).toBe(publishedIndex);
    expect(ontologyChangeStatus({ root, changeId })).toMatchObject({
      editState: "open", change: { state: "withdrawn", committedAt: null, snapshot: null, diff: null,
        withdrawal: receipt, requirementsSha256: oldOpen.change!.requirementsSha256, sourceSet: oldOpen.change!.sourceSet },
      workOrders: beforeRestart.workOrders,
    });
    expect(ontologyChangeStatus({ root })).toMatchObject({
      editState: "open", head: { importSha: parent.snapshot.importSha },
      workingImportSha: parent.snapshot.importSha, latestSeq: 0,
      change: { changeId: request.newChangeId, state: "open",
        sourceSet: receipt.sourceSet, baseline: { sourceSet: { sha256: publishedSources.sha256 } } },
      workOrders: [],
    });
    expect(() => commitOntologyChange({ root, changeId })).toThrow("ONTOLOGY_CHANGE_WITHDRAWN");
    expect(pending.apply).toThrow("ONTOLOGY_CHANGE_BINDING_REQUIRED");
    expect(recoverOntologyApply(pending.id, pending.scope.revision, pending.request)).toMatchObject({
      outcome: "blocked", reason: "PROPOSAL_WITHDRAWN", ledgerHead: { importSha: parent.snapshot.importSha },
    });
    expect(recoverOntologyApply(first.id, first.scope.revision, first.request)).toMatchObject({
      outcome: "applied", receipt: { seq: appliedFirst.seq },
    });
    const replacementOrder = {
      id: "pending", prd: request.requirements, changeId: request.newChangeId,
      ontologyPatch: { entityId: "catalog", baseImportSha: parent.snapshot.importSha, nextVersion: "authority/2" },
    };
    expect(() => prepareNativeOntology(root, { ...replacementOrder, baseRevision: pending.scope.revision,
      expectedSeq: pending.request.expectedSeq })).toThrow("ONTOLOGY_CHANGE_ORDER_ALREADY_BOUND");
    expect(() => prepareNativeOntology(root, { ...replacementOrder, id: "wrongBase",
      ontologyPatch: { ...replacementOrder.ontologyPatch, baseImportSha: discardedHead.snapshot.importSha } }))
      .toThrow("ONTOLOGY_CHANGE_BASE_CHANGED");

    const newQuality = reference(root, "updated-quality.json", {
      ...quality, cases: [{ ...quality.cases[0], sources: ["Reconciled authority agreement"] }],
    });
    const replacement = approve(root, request.newChangeId, "replacement", "registry", "partner",
      parent.snapshot.importSha, "authority/2", newQuality);
    expect(recoverOntologyApply(replacement.id, replacement.scope.revision, replacement.request)).toMatchObject({
      outcome: "blocked", reason: "STILL_APPLICABLE", ledgerHead: { importSha: parent.snapshot.importSha },
    });
    const applied = replacement.apply();
    expect(applied.merge.previousHeadImportSha).toBe(parent.snapshot.importSha);
    const final = approve(root, request.newChangeId, "reconciled", "partner", "catalog", applied.snapshot.importSha, "authority/3", newQuality).apply();
    const commit = commitOntologyChange({ root, changeId: request.newChangeId });
    expect(commit).toMatchObject({ architectureSnapshot: { number: 2, parent: 1 }, head: { importSha: final.snapshot.importSha } });
    const diff = JSON.parse(readFileSync(join(root, "snapshots", "1-to-2.diff.json"), "utf8"));
    expect(diff.applications.map((application: { job: string }) => application.job)).toEqual(["replacement", "reconciled"]);
    expect(diff.relationships.added.map((relationship: { id: string }) => relationship.id).sort())
      .toEqual(["reconciledReads", "replacementReads"]);
    expect(restartOntologyProposal(request)).toEqual(receipt);
    expect(readNativeOntologyReview(first.scope)).toEqual(oldReview);
    expect(oldOrders.map(order => readOrders(order.id))).toEqual(immutableOrders);
    for (const [path, sha] of Object.entries({ ...jobFiles, ...changeFiles })) expect(digest(readFileSync(path))).toBe(sha);
  });
});

test("restart rejects partial and acknowledged filesystem publication while preserving the active proposal", () => {
  inProject((root, ledger) => {
    const baseline = fixtureImport(root);
    const changeId = "BOOTSTRAP";
    startOntologyChange({ root, changeId, requirements: "First authority contract.", baseImportSha: baseline.importSha });
    const request = { root, changeId, newChangeId: "NEXT", requirements: "Updated authority contract.",
      reason: "New source evidence.", expectedWorkingImportSha: baseline.importSha, expectedSeq: 0 };
    const unfinished = join(root, "snapshots", "1");
    mkdirSync(unfinished, { recursive: true });
    expect(() => restartOntologyProposal(request)).toThrow("ONTOLOGY_PROPOSAL_COMMIT_IN_PROGRESS");
    expect(ontologyChangeStatus({ root }).change).toMatchObject({ changeId, state: "open" });
    expect(ontologyChangeStatus({ root, changeId: "NEXT" }).change).toBeNull();
    rmSync(unfinished, { recursive: true });
    const importFile = join(ontologyImportDir(root, false), "ontology-import-" + baseline.importSha + ".json");
    const importBytes = readFileSync(importFile);
    writeFileSync(importFile, "{}");
    expect(() => restartOntologyProposal(request)).toThrow("摘要不匹配");
    expect(ontologyChangeStatus({ root }).change).toMatchObject({ changeId, state: "open" });
    writeFileSync(importFile, importBytes);
    const bootstrap = restartOntologyProposal(request);
    expect(bootstrap.publishedBaseline).toEqual({ version: 0, importSha: baseline.importSha,
      architectureParent: 0, architectureParentDigest: null });
    expect(existsSync(join(root, "snapshots", "index.json"))).toBe(false);

    const applied = approve(root, "NEXT", "publish", "registry", "partner", baseline.importSha, "authority/1").apply();
    const fault = new Database(ledger);
    try {
      fault.exec(`CREATE TRIGGER fail_ack BEFORE UPDATE OF publication ON ontology_architecture_proposals
        BEGIN SELECT RAISE(ABORT, 'test: commit acknowledgement failed'); END`);
      expect(() => commitOntologyChange({ root, changeId: "NEXT" })).toThrow("test: commit acknowledgement failed");
      const next = { ...request, changeId: "NEXT", newChangeId: "AFTER",
        expectedWorkingImportSha: applied.snapshot.importSha, expectedSeq: applied.seq };
      const indexed = readFileSync(join(root, "snapshots", "index.json"), "utf8");
      expect(() => restartOntologyProposal(next)).toThrow("ONTOLOGY_PROPOSAL_COMMIT_IN_PROGRESS");
      expect(() => withdrawOntologyProposal({
        root, changeId: "NEXT", reason: request.reason, expectedWorkingImportSha: applied.snapshot.importSha, expectedSeq: applied.seq,
      })).toThrow("ONTOLOGY_PROPOSAL_COMMIT_IN_PROGRESS");
      expect(readFileSync(join(root, "snapshots", "index.json"), "utf8")).toBe(indexed);
      expect(ontologyChangeStatus({ root })).toMatchObject({ commitPending: true, change: { changeId: "NEXT", state: "open" } });
      expect(ontologyChangeStatus({ root, changeId: "AFTER" }).change).toBeNull();
      fault.exec("DROP TRIGGER fail_ack");
      expect(commitOntologyChange({ root, changeId: "NEXT" })).toMatchObject({ change: { state: "committed" } });
    } finally { fault.close(); }
  });
});

test("standalone withdrawal closes editing and ordinary open can publish from the archived proposal's baseline", () => {
  inProject(root => {
    const baseline = fixtureImport(root);
    const opening = { root, changeId: "OLD", requirements: "Initial contract.", baseImportSha: baseline.importSha };
    startOntologyChange(opening);
    const oldOrder = approve(root, "OLD", "applied", "registry", "partner", baseline.importSha, "authority/1");
    const abandoned = oldOrder.apply();
    const pending = approve(root, "OLD", "awaitingApply", "partner", "catalog", abandoned.snapshot.importSha, "authority/2");
    const request = { root, changeId: "OLD", reason: "Reconcile the sources before opening a new proposal.",
      expectedWorkingImportSha: abandoned.snapshot.importSha, expectedSeq: pending.request.expectedSeq };
    const events = [readOrders(oldOrder.id), readOrders(pending.id)];
    expect(() => withdrawOntologyProposal({ ...request, expectedSeq: abandoned.seq })).toThrow("ONTOLOGY_PROPOSAL_WITHDRAWAL_SEQUENCE_CHANGED");
    const withdrawn = withdrawOntologyProposal(request);
    expect(withdrawn).not.toHaveProperty("newChangeId");
    expect(ontologyChangeStatus({ root })).toMatchObject({
      change: null, editState: "committed", head: { version: 0, importSha: baseline.importSha }, workOrders: [],
    });
    expect(startOntologyChange(opening)).toMatchObject({ change: { state: "withdrawn", withdrawal: withdrawn } });
    expect(ontologyChangeStatus({ root, changeId: "OLD" })).toMatchObject({
      change: { state: "withdrawn", withdrawal: withdrawn }, workOrders: [{ state: "applied" }, { state: "approved" }],
    });
    expect(pending.apply).toThrow("ONTOLOGY_CHANGE_NOT_OPEN");
    expect(recoverOntologyApply(pending.id, pending.scope.revision, pending.request)).toMatchObject({
      outcome: "blocked", reason: "PROPOSAL_WITHDRAWN", ledgerHead: null,
    });
    expect(existsSync(join(root, "snapshots", "index.json"))).toBe(false);
    expect(() => withdrawOntologyProposal({ ...request, reason: "Different reason" })).toThrow("ONTOLOGY_PROPOSAL_WITHDRAWAL_IDEMPOTENCY_CONFLICT");
    expect(() => restartOntologyProposal({ ...request, newChangeId: "REPLACEMENT", requirements: "New contract." }))
      .toThrow("ONTOLOGY_PROPOSAL_RESTART_IDEMPOTENCY_CONFLICT");
    startOntologyChange({ root, changeId: "LATER", requirements: "Reconciled source." });
    expect(withdrawOntologyProposal(request)).toEqual(withdrawn);
    expect(ontologyChangeStatus({ root })).toMatchObject({ change: { changeId: "LATER", state: "open" }, workingImportSha: baseline.importSha });
    const replacement = approve(root, "LATER", "fresh", "catalog", "partner", baseline.importSha, "authority/1").apply();
    expect(commitOntologyChange({ root, changeId: "LATER" })).toMatchObject({
      architectureSnapshot: { number: 1, parent: 0 }, head: { importSha: replacement.snapshot.importSha },
    });
    expect(() => withdrawOntologyProposal({ ...request, changeId: "LATER", expectedWorkingImportSha: replacement.snapshot.importSha,
      expectedSeq: replacement.seq })).toThrow("ONTOLOGY_CHANGE_NOT_OPEN");
    expect([readOrders(oldOrder.id), readOrders(pending.id)]).toEqual(events);
  });
});
