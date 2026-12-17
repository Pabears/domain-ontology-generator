import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyOntologyPatch } from "../src/ontology-apply";
import { commitOntologyChange, diffOntology, ontologyChangeStatus, startOntologyChange } from "../src/ontology-changes";
import { importOntology } from "../src/ontology-imports";
import {
  decideNativeOntology, prepareNativeOntology, recordNativeOntologyReview, submitNativeOntologyCandidate,
} from "../src/native-ontology";
import { loadJson, ontologyChangeArtifactDir, revisionDir, saveJson, scopedJob } from "../src/project-artifacts";
import { digest, ledgerPath, readOrders, registerOrder, registerProject } from "../src/work-orders";

test("a legacy native order can replay its frozen input but cannot write under an unrelated proposal", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dog-legacy-unbound-")));
  const original = process.env.DDD_ORDER_DB;
  process.env.DDD_ORDER_DB = join(root, "orders.sqlite");
  try {
    await Bun.write(join(root, "base.json"), JSON.stringify({
      sdk: "dog.tier0/v3", version: "archive/0", machines: [], concepts: [
        { id: "ctx", kind: "context", term: "Context" },
        { id: "registry", kind: "entity", term: "Registry", context: "ctx" },
      ],
    }));
    const baseline = importOntology(root, "base.json");
    const project = registerProject(root).id;
    const job = "LEGACY";
    const id = scopedJob(project, job);
    const prd = "Clarify the registry term.";
    const ontologyPatch = { baseImportSha: baseline.importSha, entityId: "registry", nextVersion: "archive/1" };
    const frozen = saveJson(revisionDir(id, 1), "input", JSON.stringify({ prd, ontologyPatch, target: "patch" }));
    // Reproduce the frozen input and events persisted before proposal membership was required.
    const revision = registerOrder(id, JSON.stringify(frozen), "ddd.prd-service/v1", "native-codex-harness", undefined,
      { kind: "awaiting_candidate", data: { baseRevision: 0 } });
    const existing = readOrders(id);
    const expectedSeq = existing[0]!.events.at(-1)!.seq;
    expect(prepareNativeOntology(root, { id: job, prd, ontologyPatch })).toMatchObject({
      revision, seq: expectedSeq, inputSha: frozen.sha256, replayed: true,
    });
    const submit = () => submitNativeOntologyCandidate({ project, job, revision }, {
      expectedSeq, idempotencyKey: "new-candidate", inputSha: frozen.sha256, author: "author",
      proposal: { concepts: [{ id: "registry", kind: "entity", term: "Record registry", context: "ctx", attributes: [] }],
        relationships: [], unknowns: [] },
    });
    expect(submit).toThrow("ONTOLOGY_CHANGE_NOT_OPEN");
    const changeId = "NEW-PROPOSAL";
    startOntologyChange({ root, changeId, requirements: prd, baseImportSha: baseline.importSha });
    expect(submit).toThrow("ONTOLOGY_CHANGE_BINDING_REQUIRED");
    expect(readOrders(id)).toEqual(existing);
    expect(ontologyChangeStatus({ root, changeId }).workOrders).toEqual([]);
  } finally {
    if (original === undefined) delete process.env.DDD_ORDER_DB;
    else process.env.DDD_ORDER_DB = original;
    rmSync(root, { recursive: true, force: true });
  }
});

test("a request publishes a new snapshot and an evidence-linked diff only after the whole change is applied", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "dog-ontology-changes-")));
  const original = process.env.DDD_ORDER_DB;
  process.env.DDD_ORDER_DB = join(root, "orders.sqlite");
  try {
    const requirements = "Record receipts and expose their status.";
    const changeId = "REQ-RECEIPTS";
    const baseModel = { sdk: "dog.tier0/v3", version: "fixture/0", machines: [], concepts: [
      { id: "ctx", kind: "context", term: "Context" },
      { id: "registry", kind: "entity", context: "ctx", term: "Registry" },
      { id: "ops", kind: "aggregate", context: "ctx", root: "registry", term: "Registry operations" },
    ] };
    expect(ontologyChangeStatus({ root })).toMatchObject({ head: null, editState: "committed" });
    expect(existsSync(ledgerPath())).toBe(false);
    expect(existsSync(join(root, ".ddd_codegen"))).toBe(false);
    await Bun.write(join(root, "base.json"), JSON.stringify(baseModel));
    const base = importOntology(root, "base.json");
    expect(ontologyChangeStatus({ root })).toMatchObject({ head: null, change: null });
    async function writeSourceSet(version: string, commit: string, evidenceId = `implementation-${version}`) {
      const evidencePath = `evidence-${version}.json`;
      const evidenceText = JSON.stringify({ sources: {
        implementation: { version: "base", text: "\uFFFD" },
        ...(version === "base" ? {} : { [`implementation-${version}`]: { version, text: "\uFFFD" } }),
      } }, null, 2) + "\n";
      const evidence = { path: evidencePath, sha256: digest(evidenceText) };
      await Bun.write(join(root, evidence.path), evidenceText);
      const path = `sources-${version}.json`;
      const text = JSON.stringify({
        schema: "dog.ontology-source-set/v1", evidence, code: [
          { repository: "https://example.invalid/team/service", commit: "a".repeat(40),
            files: [{ path: "src/handler.ts", evidenceIds: ["implementation"], blobOid: "d".repeat(40), sha256: "e".repeat(64) }] },
          ...(version === "base" ? [] : [{ repository: "https://example.invalid/team/service", commit,
            files: [{ path: "src/handler-v2.ts", evidenceIds: [evidenceId], blobOid: "d".repeat(40), sha256: "e".repeat(64) }] }]),
        ],
      }, null, 2) + "\n";
      await Bun.write(join(root, path), text);
      return { path, sha256: digest(text) };
    }
    const baseSourceSet = await writeSourceSet("base", "a".repeat(40));
    const sourceSet = await writeSourceSet("target", "b".repeat(40));
    const badSourceSet = await writeSourceSet("moving", "main");
    const bindingRequest = { root, changeId, requirements, baseImportSha: base.importSha, baseSourceSet };
    expect(() => startOntologyChange({ ...bindingRequest, sourceSet: badSourceSet })).toThrow();
    const missingEvidence = await writeSourceSet("missing", "b".repeat(40), "unregistered");
    expect(() => startOntologyChange({ ...bindingRequest, sourceSet: missingEvidence }))
      .toThrow("ONTOLOGY_SOURCE_EVIDENCE_ID_MISSING");
    expect(() => startOntologyChange({ ...bindingRequest, sourceSet: { ...sourceSet, sha256: "0".repeat(64) } }))
      .toThrow("Ontology source set digest mismatch");
    expect(ontologyChangeStatus({ root }).head).toBeNull();
    const request = { ...bindingRequest, sourceSet };
    const begun = startOntologyChange(request);
    expect(begun).toMatchObject({
      head: { version: 0, importSha: base.importSha, sourceSet: { sha256: baseSourceSet.sha256 } },
      change: { state: "open", sourceSet: { sha256: sourceSet.sha256 } },
    });
    expect(startOntologyChange(request)).toEqual(begun);
    const primaryLedger = ledgerPath();
    process.env.DDD_ORDER_DB = join(root, "other-orders.sqlite");
    try {
      expect(ontologyChangeStatus({ root })).toMatchObject({ editState: "open", change: { changeId } });
      expect(ontologyChangeStatus({ root, changeId }).change).toEqual(begun.change);
      expect(existsSync(ledgerPath())).toBe(false);
      expect(() => startOntologyChange({ ...request, changeId: "OTHER-LEDGER" })).toThrow("ONTOLOGY_PROPOSAL_LEDGER_MISMATCH");
      expect(ontologyChangeStatus({ root, changeId: "OTHER-LEDGER" })).toMatchObject({
        head: { importSha: base.importSha }, editState: "open", change: null,
      });
    } finally { process.env.DDD_ORDER_DB = primaryLedger; }
    expect(() => startOntologyChange({ ...request, sourceSet: baseSourceSet })).toThrow("ONTOLOGY_CHANGE_IDEMPOTENCY_CONFLICT");
    expect(() => startOntologyChange({ ...request, requirements: "A different requirement" })).toThrow();
    expect(() => startOntologyChange({ ...request, changeId: "REQ-OVERLAP" })).toThrow();
    expect(() => commitOntologyChange({ root, changeId })).toThrow();

    await Bun.write(join(root, "merely-imported.json"), JSON.stringify({ ...baseModel, version: "fixture/unapproved" }));
    const unapproved = importOntology(root, "merely-imported.json", undefined, base.importSha);
    expect(() => commitOntologyChange({ root, changeId })).toThrow();
    expect(() => prepareNativeOntology(root, {
      id: "UNBOUND",
      prd: requirements,
      ontologyPatch: { baseImportSha: base.importSha, entityId: "registry", nextVersion: "fixture/unbound" },
    })).toThrow();

    function review(job: string, command: string, version: string, round = {
      changeId, baseImportSha: base.importSha, requirements, previous: undefined as { revision: number; seq: number } | undefined,
    }) {
      const prepared = prepareNativeOntology(root, {
        id: job, changeId: round.changeId, prd: round.requirements,
        ...(round.previous && { baseRevision: round.previous.revision, expectedSeq: round.previous.seq }),
        ontologyPatch: { baseImportSha: round.baseImportSha, entityId: "registry", nextVersion: version },
      });
      const scope = { project: prepared.project, job, revision: prepared.revision };
      const candidate = submitNativeOntologyCandidate(scope, {
        expectedSeq: prepared.seq, idempotencyKey: round.changeId + "-" + job + "-candidate", inputSha: prepared.inputSha, author: "author",
        proposal: {
          concepts: [{ id: command, kind: "command", context: "ctx", term: command, aggregate: "ops",
            attributes: [], input: [], output: [], writes: [] }],
          relationships: [{ id: command + "Relation", from: "registry", to: command, verb: "offers", evidenceClass: null }],
          unknowns: [],
        },
      });
      const binding = { candidateSha: candidate.candidateSha, candidateArtifactSha: candidate.candidateArtifactSha };
      const report = recordNativeOntologyReview(scope, {
        ...binding, expectedSeq: candidate.seq, idempotencyKey: round.changeId + "-" + job + "-review", reviewer: "independent",
        verdict: "ready_for_human_review", evidence: "Reviewed against the frozen requirement.",
      });
      const approval = decideNativeOntology(scope, {
        ...binding, expectedSeq: report.seq, reviewSeq: report.seq, idempotencyKey: round.changeId + "-" + job + "-approved",
        reviewer: "publisher", decision: "approve", evidence: "Approved the reviewed candidate.",
      });
      return (expectedHeadImportSha: string) => applyOntologyPatch(scopedJob(scope.project, job), scope.revision, {
        expectedSeq: approval.receiptSeq, idempotencyKey: round.changeId + "-" + job + "-apply",
        candidateSha: candidate.candidateSha, expectedHeadImportSha, nextVersion: version,
      });
    }

    const record = review("RECORD", "recordReceipt", "fixture/1");
    const read = review("READ", "readReceipt", "fixture/2");
    expect(() => commitOntologyChange({ root, changeId })).toThrow();
    const one = record(base.importSha);
    expect(() => read(unapproved.importSha)).toThrow();
    expect(() => commitOntologyChange({ root, changeId })).toThrow();
    const two = read(one.snapshot.importSha);
    expect(ontologyChangeStatus({ root }).head?.importSha).toBe(base.importSha);

    const frozenSet = begun.change?.sourceSet;
    if (!frozenSet) throw new Error("Expected a frozen source set");
    const archive = ontologyChangeArtifactDir(root);
    const frozenText = await Bun.file(join(archive, frozenSet.file)).text();
    expect(frozenText).toBe(await Bun.file(join(root, sourceSet.path)).text());
    const frozenEvidence = loadJson(archive, "ontology-source-set", frozenSet).evidence;
    const frozenEvidencePath = join(archive, `ontology-source-evidence-${frozenEvidence.sha256}.json`);
    const frozenEvidenceText = await Bun.file(frozenEvidencePath).text();
    const offset = frozenEvidenceText.indexOf("\uFFFD");
    if (offset < 0) throw new Error("Expected a valid UTF-8 replacement character in the fixture");
    const prefix = frozenEvidenceText.slice(0, offset);
    const suffix = frozenEvidenceText.slice(offset + 1);
    await Bun.write(frozenEvidencePath, Buffer.concat([Buffer.from(prefix), Buffer.from([0xff]), Buffer.from(suffix)]));
    expect(() => commitOntologyChange({ root, changeId })).toThrow("摘要不匹配");
    expect(ontologyChangeStatus({ root }).head?.version).toBe(0);
    await Bun.write(frozenEvidencePath, frozenEvidenceText);
    await Bun.write(join(root, sourceSet.path), "{}");
    rmSync(join(root, "evidence-target.json"));
    expect(startOntologyChange(request).change).toEqual(begun.change);
    expect(startOntologyChange({ root, changeId, requirements }).change).toEqual(begun.change);
    const fault = new Database(primaryLedger);
    const indexFile = join(root, "snapshots", "index.json");
    let publishedIndex: string;
    try {
      fault.exec(`CREATE TRIGGER fail_publication BEFORE UPDATE OF publication ON ontology_architecture_proposals
        BEGIN SELECT RAISE(ABORT, 'test: publication acknowledgement failed'); END`);
      expect(() => commitOntologyChange({ root, changeId })).toThrow("test: publication acknowledgement failed");
      publishedIndex = readFileSync(indexFile, "utf8");
      expect(JSON.parse(publishedIndex).versions.map((v: {number: number}) => v.number)).toEqual([0, 1]);
      expect(ontologyChangeStatus({ root, changeId })).toMatchObject({
        head: { version: 0 }, change: { state: "open" }, architectureSnapshot: null,
      });
      process.env.DDD_ORDER_DB = join(root, "never-created.sqlite");
      try {
        expect(ontologyChangeStatus({ root, changeId: "UNKNOWN" })).toMatchObject({
          editState: "open", commitPending: true, change: null,
        });
        expect(existsSync(ledgerPath())).toBe(false);
      } finally { process.env.DDD_ORDER_DB = primaryLedger; }
      expect(() => prepareNativeOntology(root, {
        id: "LATE", changeId, prd: requirements,
        ontologyPatch: { baseImportSha: two.snapshot.importSha, entityId: "registry", nextVersion: "fixture/late" },
      })).toThrow("ONTOLOGY_PROPOSAL_COMMIT_IN_PROGRESS");
      expect(readOrders(scopedJob(base.project, "LATE"))).toEqual([]);
      fault.exec("DROP TRIGGER fail_publication");
    } finally { fault.close(); }
    const committed = commitOntologyChange({ root, changeId });
    expect(readFileSync(indexFile, "utf8")).toBe(publishedIndex);
    expect(committed).toMatchObject({
      architectureSnapshot: { number: 1, parent: 0 },
      head: { version: 1, importSha: two.snapshot.importSha, applySeq: two.seq, sourceSet: frozenSet },
      change: { state: "committed", requirementsBytes: Buffer.byteLength(requirements), snapshot: { sourceSet: frozenSet } },
    });
    const ref = committed.change?.diff;
    if (!ref) throw new Error("Expected frozen diff");
    const diff = loadJson(ontologyChangeArtifactDir(root), "ontology-change-diff", ref);
    expect(diff.requirements).toBe(requirements);
    expect(diff.baseline.sourceSet.sha256).toBe(baseSourceSet.sha256);
    expect(diff.result.sourceSet).toEqual(frozenSet);
    expect(diff.concepts.added.map((item: { id: string }) => item.id)).toEqual(["recordReceipt", "readReceipt"]);
    expect(diff.applications.map((item: { seq: number }) => item.seq)).toEqual([one.seq, two.seq]);
    const pair = { root, fromImportSha: base.importSha, toImportSha: two.snapshot.importSha, limit: 1 };
    expect(diffOntology({ ...pair, offset: 0 })).toMatchObject({
      total: 4, nextOffset: 1, counts: { concepts: { added: 2 }, relationships: { added: 2 } },
      items: [{ kind: "concepts", change: "added", id: "recordReceipt" }],
    });
    expect(diffOntology({ ...pair, offset: 2 })).toMatchObject({
      items: [{ kind: "relationships", change: "added", id: "recordReceiptRelation" }],
    });
    expect(diffOntology({ ...pair, offset: 0, toImportSha: base.importSha })).toMatchObject({ items: [], nextOffset: null });
    expect(diffOntology({ ...pair, offset: 0, fromImportSha: pair.toImportSha, toImportSha: pair.fromImportSha }))
      .toMatchObject({ counts: { concepts: { removed: 2 }, relationships: { removed: 2 } } });
    expect(commitOntologyChange({ root, changeId })).toEqual(committed);

    // Preserve a pre-proposal ledger with a historical ID absent from the current project ledger.
    const archivePath = join(root, "formal-orders.sqlite");
    copyFileSync(primaryLedger, archivePath);
    const old = new Database(archivePath);
    const archivedId = "HISTORICAL-FORMAL";
    try {
      old.exec("PRAGMA foreign_keys=OFF; DROP TABLE ontology_architecture_proposals");
      for (const table of ["ontology_change_rounds", "ontology_change_versions", "ontology_change_members", "ontology_change_source_sets"]) {
        old.run(`UPDATE ${table} SET change_id=? WHERE change_id=?`, [archivedId, changeId]);
      }
    } finally { old.close(); }
    const nextRequest = { root, changeId: "REQ-NEXT", requirements: "Add a new requirement." };
    expect(() => startOntologyChange({ ...nextRequest, baseSourceSet })).toThrow("ONTOLOGY_CHANGE_BASE_CHANGED");
    const publishedModel = importOntology(root, "snapshots/1/model.json");
    const next = startOntologyChange({ ...nextRequest, baseImportSha: publishedModel.importSha });
    const archiveDigest = digest(readFileSync(archivePath));
    process.env.DDD_ORDER_DB = archivePath;
    try {
      expect(ontologyChangeStatus({ root }).change).toEqual(next.change);
      expect(ontologyChangeStatus({ root, changeId: archivedId })).toMatchObject({
        editState: "open", architectureSnapshot: null, workOrders: committed.workOrders,
        change: { changeId: archivedId, state: "committed", diff: ref, snapshot: { changeId: archivedId } },
      });
      expect(digest(readFileSync(archivePath))).toBe(archiveDigest);
    } finally { process.env.DDD_ORDER_DB = primaryLedger; }
    expect(startOntologyChange(nextRequest)).toEqual(next);
    expect(next).toMatchObject({
      head: { version: 1, importSha: two.snapshot.importSha, sourceSet: frozenSet },
      change: { state: "open", baseline: { importSha: two.snapshot.importSha, sourceSet: frozenSet }, sourceSet: frozenSet },
    });
    const nextChange = "REQ-NEXT";
    const third = review("READ", "readExtendedReceipt", "fixture/3", {
      changeId: nextChange, baseImportSha: two.snapshot.importSha, previous: two, requirements: "Add a new requirement.",
    })(two.snapshot.importSha);
    expect(commitOntologyChange({ root, changeId: nextChange }).head).toMatchObject({
      version: 2, importSha: third.snapshot.importSha, sourceSet: frozenSet,
    });
    expect(ontologyChangeStatus({ root, changeId })).toMatchObject({
      head: { version: 2 }, change: { snapshot: { version: 1, importSha: two.snapshot.importSha }, diff: ref },
    });
    expect(commitOntologyChange({ root, changeId })).toEqual(committed);
    await Bun.write(join(ontologyChangeArtifactDir(root, false), ref.file), "{}");
    expect(() => commitOntologyChange({ root, changeId })).toThrow("摘要不匹配");
  } finally {
    if (original === undefined) delete process.env.DDD_ORDER_DB;
    else process.env.DDD_ORDER_DB = original;
    rmSync(root, { recursive: true, force: true });
  }
});
