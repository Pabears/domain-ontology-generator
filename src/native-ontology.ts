import { assertProjectDataPath } from "./project-data-path";
import { z } from "zod/v4";
import { isDeepStrictEqual } from "node:util";
import { validateArchitecture } from "./architecture";
import { operation, positive, sha } from "./backend-contract";
import { compileOntologyProposal, ontologyCandidateSchema, ontologyProposalSchema } from "./ontology-candidate";
import { assertChangeOrderWrite, getChangeStatus } from "./ontology-change-state";
import { frozenOntologyEvidenceCatalog } from "./ontology-source-set";
import { readOntologyImport } from "./ontology-imports";
import { ontologyPatchConfig, validateOntologyPatchScope } from "./ontology-patch";
import { MAX_NATIVE_ONTOLOGY_CANDIDATE_BYTES } from "./native-ontology-capacity";
import { frozenOntologyQualitySchema, qualityReceiptSchema, readOntologyQualitySuite, requireOntologyQuality } from "./ontology-quality";
import { projectJsonReferenceSchema } from "./project-json";
import {
  canonicalRoot, existingRevisionDir, jobName, jsonReference, loadJson, revisionDir, saveJson, scopedJob, type FileRef,
} from "./project-artifacts";
import {
  digest, generationState, isNativeOntologyOrder, projectRoot, readOrders, registerNativeOntologyOrder,
  transitionOnce, type WorkOrder,
} from "./work-orders";

const word = z.string().trim().min(1).max(256);
const evidence = z.string().trim().min(1).max(16000);
const caseId = z.string().trim().min(1).max(128);
const fact = z.string().trim().min(1).max(4000);
const fileRef = z.strictObject({file:word,sha256:sha});
export const nativeOntologyScopeSchema = z.strictObject({ project:sha, job:z.string().regex(jobName), revision:positive });
type Scope = z.infer<typeof nativeOntologyScopeSchema>;

const checklist = z.array(z.strictObject({id:caseId,quote:fact})).min(1).max(200);
export const nativeOntologyPrepareSchema = z.strictObject({
  id:z.string().regex(jobName), prd:z.string().min(1).max(512 * 1024), architecture:z.record(z.string(),z.unknown()).optional(),
  ontologyPatch:ontologyPatchConfig, baseRevision:positive.optional(), expectedSeq:positive.optional(),
  acceptanceChecklist:checklist.optional(),
  changeId:z.string().regex(jobName).optional(),
  qualitySuite:projectJsonReferenceSchema.optional(),
});
export const prepareNativeOntologyInputSchema = nativeOntologyPrepareSchema;
const frozenInputSchema = prepareNativeOntologyInputSchema.omit({id:true,baseRevision:true,expectedSeq:true})
  .extend({target:z.literal("patch"),qualitySuite:frozenOntologyQualitySchema.optional()});
const acceptanceSchema = z.array(z.strictObject({
  id:caseId.optional(), requirement:caseId.optional(), given:fact, when:fact, then:fact, thenEvidence:fact.optional(),
}).refine(item => item.id !== undefined || item.requirement !== undefined, "Acceptance needs an ID or requirement")).min(1).max(500);

export const submitNativeOntologyCandidateInputSchema = z.strictObject({
  ...operation, inputSha:sha, author:word, proposal:ontologyProposalSchema, acceptance:acceptanceSchema.optional(),
});

const verdictSchema = z.enum(["ready_for_human_review","requires_rework","needs_evidence","merge_conflict"]);
export const recordNativeOntologyReviewInputSchema = z.strictObject({
  ...operation, candidateSha:sha, candidateArtifactSha:sha, reviewer:word, verdict:verdictSchema, evidence,
});
export const decideNativeOntologyInputSchema = z.strictObject({
  ...operation, reviewSeq:positive, candidateSha:sha, candidateArtifactSha:sha, reviewer:word,
  decision:z.enum(["approve","request_rework"]), evidence,
});

const candidateReadySchema = z.object({origin:z.literal("native-codex"),candidate:fileRef,candidateSha:sha,
  inputSha:sha, author:word, unknownCount:z.number().int().nonnegative(), acceptance:fileRef.optional(),
  proposalSha256:sha.optional(),quality:qualityReceiptSchema.optional()});
const nativeReviewSchema = z.object({candidateSeq:positive,inputSha:sha,candidateSha:sha,candidateArtifactSha:sha,
  reviewer:word,verdict:verdictSchema,evidence});
type CandidateReady = z.infer<typeof candidateReadySchema>;

function validateChecklist(prd: string, items: z.infer<typeof checklist> | undefined): void {
  const ids = new Set<string>();
  for (const item of items ?? []) {
    if (ids.has(item.id)) throw new Error(`Duplicate native acceptance checklist ID: ${item.id}`);
    if (!prd.includes(item.quote)) throw new Error(`Acceptance checklist quote must occur in the frozen PRD: ${item.id}`);
    ids.add(item.id);
  }
}

function validateAcceptance(input: z.infer<typeof frozenInputSchema>, rows: z.infer<typeof acceptanceSchema> | undefined) {
  const cases = new Set<string>();
  const caseIds = new Set<string>();
  const known = new Set(input.acceptanceChecklist?.map(item => item.id));
  for (const item of rows ?? []) {
    const id = item.id ?? item.requirement!;
    const key = item.requirement ?? id;
    if (item.id && caseIds.has(item.id)) throw new Error(`Duplicate native acceptance case ID: ${item.id}`);
    if (item.id) caseIds.add(item.id);
    if (known.size && !known.has(key)) throw new Error(`Acceptance case does not match the frozen checklist: ${key}`);
    if (item.thenEvidence !== undefined && !input.prd.includes(item.thenEvidence)) {
      throw new Error(`Acceptance outcome quote must occur in the frozen PRD: ${id}`);
    }
    const outcome = item.then.normalize("NFKC").trim().replace(/[。.!！]+$/u, "");
    const placeholder = ["","unused","ignored","x","符合","不符合","不输出无关内容"].includes(outcome.toLowerCase());
    const literal = /^(?:a|-?\d+(?:\.\d+)?)$/iu.test(outcome);
    const documented = item.thenEvidence && new RegExp(
      `(?:^|[^\\p{Letter}\\p{Number}_])${outcome.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{Letter}\\p{Number}_])`, "u",
    ).test(item.thenEvidence);
    if (placeholder || (literal && !documented)) throw new Error(`Acceptance case needs an observable outcome: ${id}`);
    cases.add(key);
  }
  const missing = [...known].filter(id => !cases.has(id));
  if (missing.length) throw new Error(`Missing frozen acceptance cases: ${missing.join(", ")}`);
}

export function prepareNativeOntology(rootPath: string, value: unknown) {
  const {id:job,baseRevision,expectedSeq,qualitySuite,...request} = prepareNativeOntologyInputSchema.parse(value);
  if ((baseRevision === undefined) !== (expectedSeq === undefined)) throw new Error("Native revision requires baseRevision and expectedSeq together");
  if (!request.prd.trim()) throw new Error("A frozen PRD is required");
  const architecture = request.architecture === undefined ? undefined : validateArchitecture(request.architecture);
  const root = canonicalRoot(rootPath);
  assertProjectDataPath(root);
  const base = readOntologyImport(root,request.ontologyPatch.baseImportSha);
  validateOntologyPatchScope(base.model,request.ontologyPatch);
  validateChecklist(request.prd,request.acceptanceChecklist);
  const quality = qualitySuite && readOntologyQualitySuite(root,qualitySuite);
  const project = digest(root);
  const id = scopedJob(project,job);
  const frozenRaw = JSON.stringify({...request,architecture,...(quality && {qualitySuite:quality}),target:"patch"});
  if (Buffer.byteLength(frozenRaw) > 2 * 1024 * 1024) throw new Error("Native ontology input exceeds the artifact byte limit");
  const frozen = jsonReference("input", frozenRaw);
  const result = registerNativeOntologyOrder(id,JSON.stringify(frozen),baseRevision ?? 0,expectedSeq,(revision,previousRaw,active) => {
    const previousRef = fileRef.parse(JSON.parse(previousRaw));
    const previous = loadJson(existingRevisionDir(root,id,revision),"input",previousRef);
    if (active) {
      if (previous.changeId !== request.changeId) throw new Error("Active revision must preserve its ontology change");
      const scope = ontologyPatchConfig.safeParse(previous.ontologyPatch);
      if (previous.target !== "patch" || !scope.success || !isDeepStrictEqual(scope.data,request.ontologyPatch)) {
        throw new Error("Active revision replacement must preserve the frozen ontology patch scope");
      }
    }
    const previousQuality = frozenOntologyQualitySchema.optional().parse(previous.qualitySuite);
    if (previousQuality && previousQuality.source.sha256 !== quality?.source.sha256) {
      throw new Error("Ontology revision must preserve the frozen quality suite checksum");
    }
  }, {root, changeId:request.changeId, baseImportSha:base.importSha},
    revision => saveJson(revisionDir(id, revision, root), "input", frozenRaw));
  return {project,job,...result,inputSha:frozen.sha256,baseImportSha:base.importSha,artifact:frozen,
    ...(request.changeId && {changeId:request.changeId}),
    ...(quality && {qualitySuiteSha256:quality.source.sha256})};
}

function scoped(input: Scope) {
  const scope = nativeOntologyScopeSchema.parse(input);
  const id = scopedJob(scope.project,scope.job);
  const root = projectRoot(scope.project);
  if (!root) throw new Error("Native ontology project is not registered");
  return {scope,id,root};
}

function native(order: WorkOrder): FileRef {
  if (order.ontology !== "ddd.prd-service/v1" || !isNativeOntologyOrder(order)) throw new Error("Expected a native ontology revision");
  return fileRef.parse(JSON.parse(order.raw));
}

function readOrder(id: string, revision: number) {
  const order = readOrders(id).find(item => item.revision === revision);
  if (!order) throw new Error("Native ontology revision was not found");
  return order;
}

function readyFor(order: WorkOrder) {
  const inputRef = native(order);
  const event = generationState(order);
  if (event?.kind !== "candidate_ready") throw new Error("Native ontology candidate is not ready for review");
  const ready = candidateReadySchema.parse(event.data);
  if (ready.inputSha !== inputRef.sha256) throw new Error("Native ontology candidate input binding changed");
  return {seq:event.seq,ready};
}

function candidateMatches(ready: CandidateReady, request: {candidateSha:string;candidateArtifactSha:string}): void {
  if (ready.candidateSha !== request.candidateSha || ready.candidate.sha256 !== request.candidateArtifactSha) {
    throw new Error("Native ontology candidate binding changed");
  }
}

function receipt(id: string, revision: number, seq: number, kind: string) {
  const found = readOrder(id,revision).events.find(event => event.seq === seq && event.kind === kind);
  if (!found) throw new Error("Native ontology operation receipt is unavailable");
  return found;
}

export function submitNativeOntologyCandidate(source: Scope, value: unknown, proposalSha256?: string) {
  const {scope,id,root} = scoped(source);
  const input = submitNativeOntologyCandidateInputSchema.parse(value);
  const verifiedProposalSha = sha.optional().parse(proposalSha256);
  const dir = existingRevisionDir(root,id,scope.revision);
  const result = transitionOnce(id,scope.revision,input.expectedSeq,"native-codex-harness",input.idempotencyKey,
    {operation:"native-ontology-candidate",input},(order, db) => {
      assertChangeOrderWrite(db, scope.project, id, scope.revision);
      const inputRef = native(order);
      if (generationState(order)?.kind !== "awaiting_candidate") throw new Error("Native ontology revision is not awaiting a candidate");
      if (inputRef.sha256 !== input.inputSha) throw new Error("Native ontology frozen input changed");
      const frozen = frozenInputSchema.parse(loadJson(dir,"input",inputRef));
      validateAcceptance(frozen,input.acceptance);
      const base = readOntologyImport(root,frozen.ontologyPatch.baseImportSha);
      const sourceSet = getChangeStatus(db,scope.project).change?.sourceSet;
      const {candidate,model} = compileOntologyProposal(base,frozen.ontologyPatch,input.proposal,
        frozenOntologyEvidenceCatalog(root,sourceSet));
      const quality = frozen.qualitySuite && requireOntologyQuality(model,frozen.qualitySuite);
      const raw = JSON.stringify(candidate,null,2);
      if (Buffer.byteLength(raw) > MAX_NATIVE_ONTOLOGY_CANDIDATE_BYTES) throw new Error("Native ontology candidate exceeds the artifact byte limit");
      const artifact = saveJson(dir,"candidate",raw);
      const acceptanceRaw = input.acceptance && JSON.stringify({
        inputSha:input.inputSha,candidateArtifactSha:artifact.sha256,cases:input.acceptance,
      });
      if (acceptanceRaw && Buffer.byteLength(acceptanceRaw) > 2 * 1024 * 1024) {
        throw new Error("Native ontology acceptance exceeds the artifact byte limit");
      }
      const acceptance = acceptanceRaw && saveJson(dir,"native-acceptance",acceptanceRaw);
      const gate = frozen.ontologyPatch.contextHierarchy ? "ontology-v3-and-context-scope" : "ontology-v3-and-entity-scope";
      return {kind:"candidate_ready",data:{origin:"native-codex", gate,
        pending:"external-behavior-acceptance",candidate:artifact,candidateSha:candidate.sha256,
        inputSha:input.inputSha,author:input.author,unknownCount:candidate.unknowns?.length ?? 0,
        ...(verifiedProposalSha && {proposalSha256:verifiedProposalSha}),
        ...(quality && {quality}),
        ...(acceptance && {acceptance})}};
    });
  const ready = candidateReadySchema.parse(receipt(id,scope.revision,result.seq,"candidate_ready").data);
  // Keep the normalized operation binding compatible with receipts from 0.3.0.
  if (ready.proposalSha256 && ready.proposalSha256 !== verifiedProposalSha) throw new Error("IDEMPOTENCY_CONFLICT");
  return {...scope,...result,inputSha:ready.inputSha,candidateSha:ready.candidateSha,
    candidateArtifactSha:ready.candidate.sha256,artifact:ready.candidate,...(ready.acceptance && {acceptance:ready.acceptance}),
    ...(ready.proposalSha256 && {proposalSha256:ready.proposalSha256}),...(ready.quality && {quality:ready.quality})};
}

export function recordNativeOntologyReview(source: Scope, value: unknown) {
  const {scope,id,root} = scoped(source);
  const input = recordNativeOntologyReviewInputSchema.parse(value);
  const dir = existingRevisionDir(root,id,scope.revision);
  const result = transitionOnce(id,scope.revision,input.expectedSeq,"native-codex-harness",input.idempotencyKey,
    {operation:"native-ontology-review",input},(order, db) => {
      assertChangeOrderWrite(db, scope.project, id, scope.revision);
      const {seq,ready} = readyFor(order);
      const previous = order.events.at(-1)?.kind;
      if (previous !== "candidate_ready" && previous !== "native-ontology-review") throw new Error("Native ontology review is closed");
      candidateMatches(ready,input);
      if (ready.author.toLowerCase() === input.reviewer.toLowerCase()) throw new Error("Native ontology candidate author cannot be its reviewer");
      const candidate = ontologyCandidateSchema.parse(loadJson(dir,"candidate",ready.candidate));
      if (candidate.sha256 !== ready.candidateSha || digest(candidate.content) !== ready.candidateSha) {
        throw new Error("Native ontology review candidate digest mismatch");
      }
      return {kind:"native-ontology-review",data:nativeReviewSchema.parse({...input,candidateSeq:seq,inputSha:ready.inputSha})};
    });
  const review = nativeReviewSchema.parse(receipt(id,scope.revision,result.seq,"native-ontology-review").data);
  return {...scope,...result,...review};
}

export function decideNativeOntology(source: Scope, value: unknown) {
  const {scope,id,root} = scoped(source);
  const input = decideNativeOntologyInputSchema.parse(value);
  const dir = existingRevisionDir(root,id,scope.revision);
  const result = transitionOnce(id,scope.revision,input.expectedSeq,"native-codex-harness",input.idempotencyKey,
    {operation:"native-ontology-decision",input},(order, db) => {
      assertChangeOrderWrite(db, scope.project, id, scope.revision);
      const {seq,ready} = readyFor(order);
      const reviewed = order.events.at(-1);
      if (reviewed?.kind !== "native-ontology-review" || reviewed.seq !== input.reviewSeq) {
        throw new Error("Native ontology decision requires the latest bound independent review");
      }
      const review = nativeReviewSchema.parse(reviewed.data);
      candidateMatches(ready,input);
      candidateMatches(ready,review);
      if (review.candidateSeq !== seq || review.inputSha !== ready.inputSha) throw new Error("Native ontology independent review binding changed");
      if (input.decision === "approve" && review.verdict !== "ready_for_human_review") {
        throw new Error("Native ontology independent review does not permit approval");
      }
      const candidate = ontologyCandidateSchema.parse(loadJson(dir,"candidate",ready.candidate));
      if (candidate.sha256 !== ready.candidateSha || digest(candidate.content) !== ready.candidateSha ||
          candidate.unknowns?.length !== ready.unknownCount) throw new Error("Native ontology decision candidate digest mismatch");
      const binding = {...scope,inputSha:ready.inputSha,candidateSha:ready.candidateSha,seq};
      return {kind:"external-acceptance",data:{
        outcome:input.decision === "approve" ? "passed" : "rejected",binding,sourceSeq:seq,
        candidateSha:ready.candidateSha, nativeOntologyReviewSeq:reviewed.seq, reviewer:input.reviewer,evidence:input.evidence,
        unknowns:{count:ready.unknownCount,ids:candidate.unknowns.slice(0,10).map(item => item.id),candidateArtifactSha:ready.candidate.sha256},
      }};
    });
  const event = receipt(id,scope.revision,result.seq,"external-acceptance");
  const decision = event.data as {binding:Scope;outcome:"passed"|"rejected"};
  return {...scope,...result,receiptSeq:result.seq,binding:decision.binding,outcome:decision.outcome};
}

export function readNativeOntologyReview(source: Scope) {
  const {scope,id} = scoped(source);
  const order = readOrder(id,scope.revision);
  const input = native(order);
  const generation = generationState(order);
  const event = order.events.findLast(entry => entry.kind === "candidate_ready");
  const review = order.events.findLast(entry => entry.kind === "native-ontology-review");
  const decision = order.events.findLast(entry => entry.kind === "external-acceptance");
  const application = order.events.findLast(entry => entry.kind === "ontology-patch-applied");
  const prepared = order.events.find(entry => entry.kind === "awaiting_candidate")!;
  const candidate = event ? candidateReadySchema.parse(event.data) : undefined;
  return {...scope, seq:order.events.at(-1)!.seq, preparedSeq:prepared.seq, status:generation.kind, inputSha:input.sha256,
    refs:{input,...(candidate && {candidate:candidate.candidate}),...(candidate?.acceptance && {acceptance:candidate.acceptance})},
    ...(event && candidate && {candidate:{seq:event.seq,candidateSha:candidate.candidateSha,candidateArtifactSha:candidate.candidate.sha256,
      author:candidate.author, unknownCount:candidate.unknownCount,artifact:candidate.candidate,
      ...(candidate.quality && {quality:candidate.quality}),
      ...(candidate.proposalSha256 && {proposalSha256:candidate.proposalSha256})}}),
    ...(review && {review:{seq:review.seq,...nativeReviewSchema.parse(review.data)}}),
    ...(decision && {decision:{seq:decision.seq,outcome:(decision.data as {outcome:string}).outcome}}),
    ...(application && {application:{seq:application.seq}})};
}
