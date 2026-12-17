import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  decideNativeOntology, prepareNativeOntology, recordNativeOntologyReview, submitNativeOntologyCandidate,
} from "../src/native-ontology";
import { applyOntologyPatch } from "../src/ontology-apply";
import { commitOntologyChange, ontologyChangeStatus, startOntologyChange } from "../src/ontology-changes";
import { importOntology } from "../src/ontology-imports";
import { scopedJob } from "../src/project-artifacts";
import { digest } from "../src/work-orders";

test("commit rechecks an early order's frozen quality suite after a later order invalidates its conclusion", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dog-proposal-quality-")));
  const original = process.env.DDD_ORDER_DB;
  process.env.DDD_ORDER_DB = join(root, "orders.sqlite");
  try {
    await Bun.write(join(root, "base.json"), JSON.stringify({
      sdk: "dog.tier0/v3", version: "authority/0", machines: [], concepts: [
        { id: "domain", kind: "context", term: "Domain" },
        { id: "registry", kind: "entity", context: "domain", term: "Registry" },
        { id: "partner", kind: "entity", context: "domain", term: "Partner" },
      ],
    }));
    const baseline = importOntology(root, "base.json");
    const changeId = "AUTHORITY", prd = "Clarify the direction of the registry relationship.";
    startOntologyChange({ root, changeId, requirements: prd, baseImportSha: baseline.importSha });
    const suite = JSON.stringify({
      schema: "dog.ontology-quality/v1", id: "authority", cases: [{
        id: "partnerRights", question: "May a partner act on the registry?", sources: ["Authority agreement"],
        checks: [{ kind: "forbiddenRelationship", from: "partner", to: "registry" }],
      }],
    });
    const qualitySuite = { path: "authority.json", sha256: digest(suite) };
    await Bun.write(join(root, qualitySuite.path), suite);

    function apply(from: string, to: string, baseImportSha: string, nextVersion: string, checkAuthority: boolean) {
      const prepared = prepareNativeOntology(root, {
        id: from, prd, changeId, ontologyPatch: { entityId: from, baseImportSha, nextVersion },
        ...(checkAuthority && { qualitySuite }),
      });
      const { project, job, revision } = prepared;
      const scope = { project, job, revision };
      const candidate = submitNativeOntologyCandidate(scope, {
        expectedSeq: prepared.seq, idempotencyKey: job + "-candidate", inputSha: prepared.inputSha, author: "author",
        proposal: { concepts: [], relationships: [{ id: from + "Reads", from, to, verb: "reads", evidenceClass: null }], unknowns: [] },
      });
      const binding = { candidateSha: candidate.candidateSha, candidateArtifactSha: candidate.candidateArtifactSha };
      const review = recordNativeOntologyReview(scope, {
        ...binding, expectedSeq: candidate.seq, idempotencyKey: job + "-review", reviewer: "peer",
        verdict: "ready_for_human_review", evidence: "Checked the stated direction.",
      });
      const approval = decideNativeOntology(scope, {
        ...binding, expectedSeq: review.seq, reviewSeq: review.seq, idempotencyKey: job + "-decide",
        reviewer: "publisher", decision: "approve", evidence: "Approved the reviewed candidate.",
      });
      return applyOntologyPatch(scopedJob(project, job), revision, {
        expectedSeq: approval.seq, idempotencyKey: job + "-apply", candidateSha: candidate.candidateSha,
        expectedHeadImportSha: baseImportSha, nextVersion,
      });
    }

    const first = apply("registry", "partner", baseline.importSha, "authority/1", true);
    const last = apply("partner", "registry", first.snapshot.importSha, "authority/2", false);
    expect(last.snapshot.modelVersion).toBe("authority/2");
    // The frozen assertions must survive changes to the originating project file.
    rmSync(join(root, qualitySuite.path));
    expect(() => commitOntologyChange({ root, changeId })).toThrow("partnerRights/forbiddenRelationshipPresent");
    const status = ontologyChangeStatus({ root, changeId });
    expect(status.change).toMatchObject({ state: "open", snapshot: null });
    expect(status.head?.importSha).toBe(baseline.importSha);
    expect(status.workOrders.map(order => order.state)).toEqual(["applied", "applied"]);
    expect(existsSync(join(root, "snapshots", "1"))).toBe(false);
  } finally {
    if (original === undefined) delete process.env.DDD_ORDER_DB;
    else process.env.DDD_ORDER_DB = original;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a reviewed machine publishes with each rule bound to frozen source evidence", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dog-machine-publication-")));
  const original = process.env.DDD_ORDER_DB;
  process.env.DDD_ORDER_DB = join(root, "orders.sqlite");
  try {
    const baseModel = { sdk: "dog.tier0/v3", version: "registry/0", machines: [], concepts: [
      { id: "domain", kind: "context", term: "Domain" },
      { id: "registry", kind: "entity", context: "domain", term: "Registry" },
      { id: "registryOps", kind: "aggregate", context: "domain", root: "registry", term: "Operations" },
      { id: "markReady", kind: "command", context: "domain", aggregate: "registryOps", term: "Mark ready",
        input: {}, output: {} },
    ] };
    await Bun.write(join(root, "base.json"), JSON.stringify(baseModel));
    const baseline = importOntology(root, "base.json");
    const commit = "b".repeat(40), blobOid = "c".repeat(40), byteSha = "d".repeat(64);
    const evidence = JSON.stringify({ sources: { E1: {
      kind: "fixedRepositoryFile", commit, path: "fixed-code.swift", claim: "marks ready" } } });
    await Bun.write(join(root, "evidence.json"), evidence);
    const sourceSetText = JSON.stringify({ schema: "dog.ontology-source-set/v1",
      evidence: { path: "evidence.json", sha256: digest(evidence) }, code: [{
        repository: "https://example.com/dog.git", commit,
        files: [{ path: "fixed-code.swift", evidenceIds: ["E1"], blobOid, sha256: byteSha }],
      }] });
    await Bun.write(join(root, "sources.json"), sourceSetText);
    const sourceSet = { path: "sources.json", sha256: digest(sourceSetText) };
    const changeId = "REGISTRY-LIFE";
    startOntologyChange({ root, changeId, requirements: "Publish the registry lifecycle with fixed evidence.",
      baseImportSha: baseline.importSha, sourceSet });
    const rule = { id: "registry.ready", from: "absent", command: "markReady", guard: { op: "always" },
      to: "ready", outcome: "recorded", sourceRefs: ["E1"] };
    const machine = { id: "registryLife", aggregate: "registryOps", status: "active",
      states: ["absent", "ready"], fields: [], rules: [rule] };
    const quality = JSON.stringify({ schema: "dog.ontology-quality/v1", id: "registry-life", cases: [{
      id: "complete-machine", question: "Is the registry machine complete?", sources: ["E1"],
      checks: [{ kind: "machine", id: machine.id, aggregate: machine.aggregate, status: machine.status, states: machine.states,
        fields: {}, rules: machine.rules }],
    }] });
    await Bun.write(join(root, "quality.json"), quality);
    const prepared = prepareNativeOntology(root, { id: "REGISTRY", changeId,
      prd: "Publish the reviewed registry machine.",
      ontologyPatch: { baseImportSha: baseline.importSha, entityId: "registry", nextVersion: "registry/1" },
      qualitySuite: { path: "quality.json", sha256: digest(quality) } });
    const scope = { project: prepared.project, job: prepared.job, revision: prepared.revision };
    const unknown = { id: "ready-device-check", status: "unknown", kind: "transition",
      objectId: rule.id, machineId: machine.id, field: "deviceEffect", scope: "target device",
      reason: "The fixed code does not prove device persistence.",
      neededEvidence: "A device readback after cold start.", sourceRefs: ["E1"] };
    const input = { expectedSeq: prepared.seq, inputSha: prepared.inputSha, idempotencyKey: "machine-candidate",
      author: "author", proposal: { concepts: [], relationships: [], machines: [machine], unknowns: [unknown] } };
    expect(() => submitNativeOntologyCandidate(scope, { ...input,
      proposal: { ...input.proposal, machines: [{ ...machine, rules: [{ ...rule, sourceRefs: ["E2"] }] }] } }))
      .toThrow("ONTOLOGY_MACHINE_SOURCE_ID_MISSING");
    expect(() => submitNativeOntologyCandidate(scope, { ...input,
      proposal: { ...input.proposal, unknowns: [{ ...unknown, sourceRefs: ["E2"] }] } }))
      .toThrow("ONTOLOGY_UNKNOWN_SOURCE_ID_MISSING");
    const candidate = submitNativeOntologyCandidate(scope, input);
    const binding = { candidateSha: candidate.candidateSha, candidateArtifactSha: candidate.candidateArtifactSha };
    const review = recordNativeOntologyReview(scope, { ...binding, expectedSeq: candidate.seq,
      idempotencyKey: "machine-review", reviewer: "peer", verdict: "ready_for_human_review",
      evidence: "Compared the transition with the fixed source." });
    const decision = decideNativeOntology(scope, { ...binding, expectedSeq: review.seq, reviewSeq: review.seq,
      idempotencyKey: "machine-decision", reviewer: "publisher", decision: "approve",
      evidence: "Approved the reviewed transition." });
    const applied = applyOntologyPatch(scopedJob(scope.project, scope.job), scope.revision, {
      expectedSeq: decision.seq, idempotencyKey: "machine-apply", candidateSha: candidate.candidateSha,
      expectedHeadImportSha: baseline.importSha, nextVersion: "registry/1" });
    expect(applied.snapshot.modelVersion).toBe("registry/1");
    commitOntologyChange({ root, changeId });
    const published = await Bun.file(join(root, "snapshots/1/model.json")).json();
    expect(published.machines).toEqual([{ ...machine, fields: {} }]);
    const archivedUnknowns = await Bun.file(join(root, "snapshots/1/unknowns.json")).json();
    expect(archivedUnknowns.entries[0].items).toEqual([unknown]);
    const index = await Bun.file(join(root, "snapshots/index.json")).json();
    expect(index.versions[1].unknownLedger).toBe("1/unknowns.json");
    expect(index.versions[1].unknownCount).toBe(1);
    expect(ontologyChangeStatus({ root, changeId }).change?.state).toBe("committed");
  } finally {
    if (original === undefined) delete process.env.DDD_ORDER_DB;
    else process.env.DDD_ORDER_DB = original;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pending machine unknown cannot rebase over another entity's new machine ID", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dog-unknown-rebase-")));
  const original = process.env.DDD_ORDER_DB;
  process.env.DDD_ORDER_DB = join(root, "orders.sqlite");
  try {
    await Bun.write(join(root, "base.json"), JSON.stringify({ sdk: "dog.tier0/v3", version: "unknown/0", machines: [],
      concepts: [
        { id: "domain", kind: "context", term: "Domain" },
        { id: "left", kind: "entity", context: "domain", term: "Left" },
        { id: "right", kind: "entity", context: "domain", term: "Right" },
        { id: "leftOps", kind: "aggregate", context: "domain", root: "left", term: "Left operations" },
        { id: "rightOps", kind: "aggregate", context: "domain", root: "right", term: "Right operations" },
        { id: "rightRun", kind: "command", context: "domain", aggregate: "rightOps", term: "Run",
          input: {}, output: {} },
      ] }));
    const base = importOntology(root, "base.json");
    const evidence = JSON.stringify({ sources: { U1: { kind: "userRequest", claim: "Research lifecycle" } } });
    await Bun.write(join(root, "evidence.json"), evidence);
    const set = JSON.stringify({ schema: "dog.ontology-source-set/v1",
      evidence: { path: "evidence.json", sha256: digest(evidence) }, code: [] });
    await Bun.write(join(root, "source-set.json"), set);
    const changeId = "UNKNOWN-REBASE";
    startOntologyChange({ root, changeId, requirements: "Keep uncertain machines with the correct entity.",
      baseImportSha: base.importSha, sourceSet: { path: "source-set.json", sha256: digest(set) } });
    const left = prepareNativeOntology(root, { id: "LEFT", changeId, prd: "Edit left while recording an unknown.",
      ontologyPatch: { baseImportSha: base.importSha, entityId: "left", nextVersion: "unknown/2" } });
    const right = prepareNativeOntology(root, { id: "RIGHT", changeId, prd: "Add a right research machine.",
      ontologyPatch: { baseImportSha: base.importSha, entityId: "right", nextVersion: "unknown/1" } });
    function approve(prepared: typeof left, proposal: object) {
      const scope = { project: prepared.project, job: prepared.job, revision: prepared.revision };
      const candidate = submitNativeOntologyCandidate(scope, { expectedSeq: prepared.seq,
        idempotencyKey: `${prepared.job}-candidate`, inputSha: prepared.inputSha, author: "author", proposal });
      const binding = { candidateSha: candidate.candidateSha, candidateArtifactSha: candidate.candidateArtifactSha };
      const review = recordNativeOntologyReview(scope, { ...binding, expectedSeq: candidate.seq,
        idempotencyKey: `${prepared.job}-review`, reviewer: "peer", verdict: "ready_for_human_review",
        evidence: "Reviewed the stated scope." });
      const decision = decideNativeOntology(scope, { ...binding, expectedSeq: review.seq, reviewSeq: review.seq,
        idempotencyKey: `${prepared.job}-decision`, reviewer: "publisher", decision: "approve",
        evidence: "Approved the reviewed scope." });
      return { scope, candidate, decision };
    }
    const pending = approve(left, { concepts: [{ id: "left", kind: "entity", context: "domain",
      term: "Left", attributes: [{ key: "note", value: "reviewed" }] }], relationships: [], unknowns: [{
        id: "future-left-machine", kind: "machine", status: "unknown", objectId: "futureLife",
        aggregateId: "leftOps", field: null, scope: "research", reason: "No machine has been implemented.",
        neededEvidence: "A fixed implementation and device observation.", sourceRefs: ["U1"],
      }] });
    const implemented = approve(right, { concepts: [], relationships: [], machines: [{
      id: "futureLife", aggregate: "rightOps", status: "proposed", states: ["idle", "done"], fields: [],
      rules: [{ id: "futureLife.run", from: "idle", command: "rightRun", guard: { op: "always" },
        to: "done", outcome: "proposed", sourceRefs: ["U1"] }],
    }], unknowns: [] });
    const applied = applyOntologyPatch(scopedJob(right.project, right.job), right.revision, {
      expectedSeq: implemented.decision.seq, idempotencyKey: "right-apply",
      candidateSha: implemented.candidate.candidateSha, expectedHeadImportSha: base.importSha, nextVersion: "unknown/1" });
    expect(() => applyOntologyPatch(scopedJob(left.project, left.job), left.revision, {
      expectedSeq: pending.decision.seq, idempotencyKey: "left-apply",
      candidateSha: pending.candidate.candidateSha, expectedHeadImportSha: applied.snapshot.importSha,
      nextVersion: "unknown/2" })).toThrow("ONTOLOGY_MERGE_CONFLICT: model left not_applicable");
  } finally {
    if (original === undefined) delete process.env.DDD_ORDER_DB;
    else process.env.DDD_ORDER_DB = original;
    rmSync(root, { recursive: true, force: true });
  }
});
