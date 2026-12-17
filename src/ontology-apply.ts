import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod/v4";
import { applyOntologyPatchRequest, positive, recoverOntologyApplyRequest, rejectedOntologyApply, sha } from "./backend-contract";
import { assertChangeApplication, isWithdrawnChangeOrder, lastProjectApplication } from "./ontology-change-state";
import { importOntology, readOntologyImport } from "./ontology-imports";
import { mergeOntologyPatch } from "./ontology-merge";
import { assertOntologyEnumBaseOptIn, buildOntologyPatch, ontologyPatchConfig } from "./ontology-patch";
import { checkOntologyCandidateUnknowns, ontologyCandidateSchema } from "./ontology-candidate";
import { assertRequiredOntologyUnknownIds } from "./ontology-unknowns";
import { frozenOntologyQualitySchema, requireOntologyQuality } from "./ontology-quality";
import { existingRevisionDir, loadJson, saveJson, scopeOf, type FileRef } from "./project-artifacts";
import { digest, inspectTransitionOnce, isNativeOntologyOrder, projectRoot, readOrders, transitionOnce, type Entry, type WorkOrder } from "./work-orders";

const approvalSchema = z.object({
  outcome: z.literal("passed"),
  binding: z.object({ project: sha, job: z.string(), revision: positive, inputSha: sha, candidateSha: sha, seq: positive }),
  candidateSha: sha,
  sourceSeq: positive,
  nativeOntologyReviewSeq: positive.optional(),
  unknowns: z.object({ count: z.number().int().nonnegative(), candidateArtifactSha: sha }).optional(),
});
type ApplyRequest = z.infer<typeof applyOntologyPatchRequest>;
type OntologyScope = NonNullable<ReturnType<typeof scopeOf>>;
const applyOperation = (request: ApplyRequest) => ({operation: "apply-ontology-patch", request});

function candidateApproval(order: WorkOrder, scope: OntologyScope, request: ApplyRequest, approval: Entry | undefined) {
  const ready = approval && order.events.findLast(event => event.seq < approval.seq && event.kind === "candidate_ready");
  if (approval?.kind !== "external-acceptance" || !ready) {
    throw new Error("Ontology application requires the current candidate's external approval");
  }
  const accepted = approvalSchema.parse(approval.data);
  const binding = accepted.binding;
  const inputRef = JSON.parse(order.raw) as FileRef;
  if (binding.project !== scope.project || binding.job !== scope.job || binding.revision !== order.revision ||
      binding.inputSha !== inputRef.sha256 || binding.candidateSha !== request.candidateSha ||
      accepted.candidateSha !== request.candidateSha || accepted.sourceSeq !== binding.seq || binding.seq < ready.seq) {
    throw new Error("Ontology approval binding does not match the candidate");
  }
  const {candidate:candidateRef, origin} = ready.data as { candidate: FileRef; origin?: string };
  if (origin === "native-codex" || isNativeOntologyOrder(order)) {
    const predecessor = order.events.findLast(event => event.seq < approval.seq);
    const proof = z.object({candidateSeq:positive,inputSha:sha,candidateSha:sha,candidateArtifactSha:sha,
      verdict:z.literal("ready_for_human_review")}).safeParse(predecessor?.data);
    if (origin !== "native-codex" || !isNativeOntologyOrder(order) || predecessor?.kind !== "native-ontology-review" ||
        predecessor.seq !== accepted.nativeOntologyReviewSeq || !proof.success || proof.data.candidateSeq !== ready.seq ||
        binding.seq !== ready.seq || proof.data.inputSha !== inputRef.sha256 || proof.data.candidateSha !== request.candidateSha ||
        proof.data.candidateArtifactSha !== candidateRef.sha256 || accepted.unknowns?.candidateArtifactSha !== candidateRef.sha256) {
      throw new Error("Native ontology application requires the exact independent approval proof");
    }
  }
  return {accepted, approval, inputRef, candidateRef};
}

function applyReceipt(scope: OntologyScope, revision: number, result: {seq:number;replayed:boolean}, events?: Entry[]) {
  const applied = events?.find(event => event.seq === result.seq && event.kind === "ontology-patch-applied");
  if (!applied) throw new Error("Ontology application receipt missing");
  return { ...result, ...scope, revision, ...(applied.data as {
    snapshot: ReturnType<typeof importOntology>;
    merge: { approvedBaseImportSha: string; previousHeadImportSha: string; rebased: boolean };
    quality?: ReturnType<typeof requireOntologyQuality>;
  }) };
}

export function applyOntologyPatch(id: string, revision: number, request: ApplyRequest) {
  const scope = scopeOf(id);
  const root = scope && projectRoot(scope.project);
  if (!scope || !root) throw new Error("Ontology application requires a registered project revision");
  const result = transitionOnce(id, revision, request.expectedSeq, "client", request.idempotencyKey,
    applyOperation(request), (order, db) => {
      const change = assertChangeApplication(db, scope.project, id, revision, request.expectedHeadImportSha);
      if (order.events.some(event => event.kind === "ontology-patch-applied")) {
        throw new Error("Ontology patch was already applied");
      }
      const {accepted, approval, inputRef, candidateRef} = candidateApproval(order, scope, request, order.events.at(-1));
      const dir = existingRevisionDir(root, id, revision);
      const input = loadJson(dir, "input", inputRef);
      const patch = ontologyPatchConfig.parse(input.ontologyPatch);
      if (input.target !== "patch") throw new Error("Not an ontology patch work order");
      if (isNativeOntologyOrder(order) && request.nextVersion !== patch.nextVersion) {
        throw new Error("Native ontology application must use its frozen publication version");
      }

      const candidate = ontologyCandidateSchema.parse(loadJson(dir, "candidate", candidateRef));
      const base = readOntologyImport(root, patch.baseImportSha);
      assertOntologyEnumBaseOptIn(base.model, patch);
      const rebuilt = buildOntologyPatch(base.model, patch, candidate.delta);
      if (candidate.baseImportSha !== base.importSha || candidate.baseSha256 !== base.contractSha ||
          candidate.sha256 !== request.candidateSha || digest(rebuilt.source) !== candidate.sha256 ||
          rebuilt.source !== candidate.content || !isDeepStrictEqual(rebuilt.diff, candidate.diff)) {
        throw new Error("Ontology candidate does not match the frozen patch");
      }
      assertRequiredOntologyUnknownIds(candidate.unknowns, patch.requiredUnknownIds);
      if (candidate.unknowns !== undefined && (
        accepted.unknowns?.candidateArtifactSha !== candidateRef.sha256 ||
        accepted.unknowns.count !== candidate.unknowns.length ||
        !isDeepStrictEqual(candidate.unknowns, checkOntologyCandidateUnknowns(candidate.unknowns, patch, base.model, rebuilt))
      )) {
        throw new Error("Ontology approval must bind the original unknown evidence");
      }
      const headSha = change.headImportSha;
      const head = headSha === base.importSha ? base : readOntologyImport(root, headSha);
      const nextVersion = request.nextVersion ?? patch.nextVersion;
      let baseInLineage = false;
      let versionImportSha: string | undefined;
      for (let ancestor = head; ;) {
        if (ancestor.importSha === base.importSha) baseInLineage = true;
        if (ancestor.model.version === nextVersion) versionImportSha ??= ancestor.importSha;
        const parent = ancestor.baseImportSha;
        if (!parent) break;
        ancestor = parent === base.importSha ? base : readOntologyImport(root, parent);
      }
      if (!baseInLineage) throw new Error("ONTOLOGY_BASE_NOT_ANCESTOR");
      if (versionImportSha) throw new Error(`ONTOLOGY_VERSION_ALREADY_IN_LINEAGE: ${nextVersion} (${versionImportSha})`);
      let merged = mergeOntologyPatch(base.model, patch, candidate.delta, head.model, nextVersion);
      if (merged.ok && head.importSha !== base.importSha && candidate.unknowns?.length) {
        try {
          checkOntologyCandidateUnknowns(candidate.unknowns, patch, head.model, merged);
        } catch (error) {
          merged = { ok: false, conflicts: [{ kind: "model", id: patch.entityId, reason: "not_applicable",
            detail: error instanceof Error ? error.message : String(error) }] };
        }
      }
      if (!merged.ok) {
        const report = saveJson(dir, "ontology-conflict", JSON.stringify({
          approvalSeq: approval.seq, candidateSha: request.candidateSha,
          approvedBaseImportSha: base.importSha, currentHeadImportSha: head.importSha, conflicts: merged.conflicts,
        }));
        const first = merged.conflicts[0]!;
        throw new Error(`ONTOLOGY_MERGE_CONFLICT: ${first.kind} ${first.id} ${first.reason}; ${merged.conflicts.length} total; ${report.file}`);
      }
      const suite = isNativeOntologyOrder(order) && frozenOntologyQualitySchema.optional().parse(input.qualitySuite);
      const quality = suite && requireOntologyQuality(merged.model, suite);
      const modelRef = saveJson(dir, "ontology-model", JSON.stringify(merged.model));
      const snapshot = importOntology(root, relative(root, join(dir, modelRef.file)), modelRef.sha256, head.importSha);
      const merge = { approvedBaseImportSha: base.importSha, previousHeadImportSha: head.importSha,
        rebased: head.importSha !== base.importSha };
      return { kind: "ontology-patch-applied", data: {
        approvalSeq: approval.seq, candidateSha: request.candidateSha, merge, snapshot,
        changeId:change.changeId,
        ...(quality && { quality }),
        ...(accepted.unknowns && { unknowns: accepted.unknowns }),
      } };
    });
  const order = readOrders(id).find(item => item.revision === revision);
  return applyReceipt(scope, revision, result, order?.events);
}

export function recoverOntologyApply(id: string, revision: number, request: z.infer<typeof recoverOntologyApplyRequest>) {
  const scope = scopeOf(id);
  const root = scope && projectRoot(scope.project);
  if (!scope || !root) throw new Error("Ontology application recovery requires a registered project revision");
  return inspectTransitionOnce(id, revision, request.expectedSeq, request.idempotencyKey, applyOperation(request),
    (order, currentRevision, replaySeq, db) => {
      if (replaySeq !== undefined) {
        const receipt = applyReceipt(scope, revision, {seq:replaySeq,replayed:true}, order.events);
        return {outcome:"applied",receipt} as const;
      }
      const approvalEvent = order.events.find(event => event.seq === request.expectedSeq);
      const {inputRef, accepted, candidateRef} = candidateApproval(order, scope, request, approvalEvent);
      const input = loadJson(existingRevisionDir(root, id, revision), "input", inputRef);
      const patch = ontologyPatchConfig.parse(input.ontologyPatch);
      if (input.target !== "patch" || request.nextVersion !== patch.nextVersion ||
          (accepted.unknowns !== undefined && accepted.unknowns.candidateArtifactSha !== candidateRef.sha256)) {
        throw new Error("Recovery requires the original approval and its frozen publication version");
      }
      const ledgerHead = lastProjectApplication(db, scope.project);
      if (order.events.some(event => event.kind === "ontology-patch-applied")) {
        return {outcome:"blocked",reason:"ALREADY_APPLIED_WITH_DIFFERENT_KEY",ledgerHead} as const;
      }
      if (isWithdrawnChangeOrder(db, scope.project, id, revision)) {
        return {outcome:"blocked",reason:"PROPOSAL_WITHDRAWN",ledgerHead} as const;
      }
      if (ledgerHead && ledgerHead.importSha !== request.expectedHeadImportSha) {
        return {outcome:"blocked",reason:"HEAD_CHANGED",ledgerHead} as const;
      }
      // Verify the expected snapshot exists. For the first application, the local publisher attests its materialized head.
      readOntologyImport(root, request.expectedHeadImportSha);
      const currentSeq = order.events.at(-1)!.seq;
      const proof = currentRevision > revision ? {reason:"STALE_REVISION",currentRevision}
        : currentSeq > request.expectedSeq ? {reason:"STALE_SEQUENCE",currentSeq} : undefined;
      if (!proof) return {outcome:"blocked",reason:"STILL_APPLICABLE",ledgerHead} as const;
      return rejectedOntologyApply.parse({outcome:"permanently_stale",...scope,revision,request,ledgerHead,proof});
    });
}
