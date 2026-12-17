import type { Rule } from "../tier0/machine";

// DOG domain ontology. Comparisons that fit one eq/ne or always are machines.
// Functions keep the checks that are not a single comparison.
// S0–S12 and the lease history algebra stay out of this model.

const reviewStates = ["awaiting_review", "needs_decision", "reviewed"] as const;
const runStates = ["working", "paused", "finished"] as const;
const projectRef = { type: "ref", concept: "project" } as const;
const orderRef = { type: "ref", concept: "workOrder" } as const;
const accepted = { accepted: "boolean" } as const;
const runInput = {
  seq: "number", paused: "boolean", finished: "boolean", lease: "number", self: "boolean",
} as const;

function always(id: string, from: string, command: string, to: string, outcome: string): Rule {
  return { id, from, command, guard: { op: "always" }, to, outcome };
}
function compare(id: string, from: string, command: string, entityField: string, inputField: string,
  eqTo: string, eqOutcome: string, neTo: string, neOutcome: string): Rule[] {
  return [
    { id: id + ".eq", from, command, guard: { op: "eq", entityField, inputField }, to: eqTo, outcome: eqOutcome },
    { id: id + ".ne", from, command, guard: { op: "ne", entityField, inputField }, to: neTo, outcome: neOutcome },
  ];
}

function reviewRules(from: (typeof reviewStates)[number]): Rule[] {
  const replay = from === "reviewed";
  const fields = { entityField: "revision", inputField: "requestedRevision" } as const;
  return [
    { id: from + ".stale", from, command: "submitReview", guard: { op: "ne", ...fields },
      to: from, outcome: "stale_revision" },
    { id: from + ".current", from, command: "submitReview", guard: { op: "eq", ...fields },
      to: "reviewed", outcome: replay ? "check_replay" : "record_review" },
  ];
}

const dog = "dog";

export const dogOntology = {
  sdk: "dog.tier0/v3",
  version: "dog/4",
  concepts: [
    { id: dog, kind: "context", parent: null, term: "DOG 研发工单",
      attributes: { definition: "从项目登记到工单交付，管理工单修订及本体草案。" } },
    { id: "projectRegistration", kind: "context", parent: dog, term: "项目登记",
      attributes: { definition: "登记参与工单流程的项目，核对项目标识与项目根路径。" } },
    { id: "workOrderLifecycle", kind: "context", parent: dog, term: "工单执行",
      attributes: { definition: "创建工单修订，领取、暂停或恢复工作，核对证据并接收交付。" } },
    { id: "draftLifecycle", kind: "context", parent: dog, term: "本体草案",
      attributes: { definition: "管理本体草案的作废及重复作废。" } },
    { id: "planApproval", kind: "context", parent: "workOrderLifecycle", term: "修订审批",
      attributes: { definition: "按工单修订核对授权、版本和幂等键，并记录计划审批结果。" } },
    { id: "revisionSubscriptions", kind: "context", parent: "workOrderLifecycle", term: "修订订阅",
      attributes: { definition: "管理对工单修订的订阅，支持单独取消订阅。" } },
    { id: "digest", kind: "valueObject", context: dog, term: "内容摘要" },
    { id: "evidenceRef", kind: "valueObject", context: dog, term: "证据引用" },

    { id: "checkCanonicalRoot", kind: "function", context: "projectRegistration", term: "项目 id 是否为路径摘要",
      input: { root: "string", projectId: "string" }, output: accepted,
      source: "if (!input.root.startsWith('/')) throw new Error('not canonical');\nconst id = new Bun.CryptoHasher('sha256').update(input.root).digest('hex');\nif (id !== input.projectId) throw new Error('bad project id');\nreturn { accepted: true };\n" },
    { id: "requireEvidence", kind: "function", context: "workOrderLifecycle", term: "证据名是否齐全",
      input: { required: "string", present: "string" }, output: accepted,
      source: "const required = input.required.split(',').filter(Boolean);\nconst present = new Set(input.present.split(',').filter(Boolean));\nif (required.some(name => !present.has(name))) throw new Error('missing evidence');\nreturn { accepted: true };\n" },
    { id: "requireDestination", kind: "function", context: "workOrderLifecycle", term: "交付目的地是否非空",
      input: { destination: "string" }, output: accepted,
      source: "if (input.destination.trim().length === 0) throw new Error('missing destination');\nreturn { accepted: true };\n" },
    { id: "requireReason", kind: "function", context: "workOrderLifecycle", term: "拒绝时返修原因是否非空",
      input: { accepted: "boolean", reason: "string" }, output: accepted,
      source: "if (!input.accepted && input.reason.trim().length === 0) throw new Error('missing reason');\nreturn { accepted: true };\n" },
    { id: "authorizeS4", kind: "function", context: "workOrderLifecycle", term: "S4 通过是否已授权",
      input: { stage: "string", accepted: "boolean", authorized: "boolean" }, output: accepted,
      source: "if (input.stage === 'S4' && input.accepted && !input.authorized) throw new Error('unauthorized');\nreturn { accepted: true };\n" },
    { id: "requireKey", kind: "function", context: "planApproval", term: "幂等键是否非空",
      input: { idempotencyKey: "string" }, output: accepted,
      source: "if (input.idempotencyKey.trim().length === 0) throw new Error('missing key');\nreturn { accepted: true };\n" },
    { id: "checkDigest", kind: "function", context: "draftLifecycle", term: "草案摘要是否为十六进制",
      input: { digest: "string" }, output: accepted,
      source: "if (!/^[a-f0-9]{64}$/.test(input.digest)) throw new Error('bad digest');\nreturn { accepted: true };\n" },

    { id: "projectRoot", kind: "entity", context: "projectRegistration", term: "项目根" },
    { id: "project", kind: "aggregate", context: "projectRegistration", root: "projectRoot", term: "项目" },
    { id: "registerProject", kind: "command", context: "projectRegistration", aggregate: "project", term: "登记项目",
      input: { root: "string", exists: "boolean", projectId: "string" }, output: { projectId: projectRef }, writes: ["project"] },
    { id: "canonicalProjectRoot", kind: "invariant", context: "projectRegistration", aggregate: "project", term: "路径存在且项目 id 等于路径摘要",
      judge: "checkCanonicalRoot" },

    { id: "revisionRecord", kind: "entity", context: "workOrderLifecycle", term: "工单修订" },
    { id: "workOrder", kind: "aggregate", context: "workOrderLifecycle", root: "revisionRecord", term: "工单修订" },
    { id: "openWorkflow", kind: "command", context: "workOrderLifecycle", aggregate: "workOrder", term: "开启工作流",
      input: { candidate: "string", project: projectRef }, output: { opened: "boolean" }, writes: ["workOrder"] },
    { id: "claimNode", kind: "command", context: "workOrderLifecycle", aggregate: "workOrder", term: "领取节点",
      input: runInput, output: { claimed: "boolean" }, writes: ["workOrder"] },
    { id: "submitReceipt", kind: "command", context: "workOrderLifecycle", aggregate: "workOrder", term: "提交回执",
      input: {
        stage: "string", role: "string", candidate: "string", fixer: "string",
        receiptLease: "number", sourceProject: "string", sourceJob: "string", sourceRevision: "number",
        reason: "string", authorized: "boolean", accepted: "boolean", destination: "string",
        required: "string", present: "string", paused: "boolean", finished: "boolean",
      }, output: { advanced: "boolean" }, writes: ["workOrder"] },
    { id: "pauseWork", kind: "command", context: "workOrderLifecycle", aggregate: "workOrder", term: "暂停工单",
      input: runInput, output: { paused: "boolean" }, writes: ["workOrder"] },
    { id: "resumeWork", kind: "command", context: "workOrderLifecycle", aggregate: "workOrder", term: "恢复工单",
      input: runInput, output: { paused: "boolean" }, writes: ["workOrder"] },
    { id: "nodeCompleted", kind: "event", context: "workOrderLifecycle", aggregate: "workOrder", term: "节点完成", payload: { stage: "string" } },
    { id: "workDelivered", kind: "event", context: "workOrderLifecycle", aggregate: "workOrder", term: "工单交付", payload: { destination: "string" } },
    { id: "receiptMatchesNode", kind: "invariant", context: "workOrderLifecycle", aggregate: "workOrder", term: "回执的阶段、角色、候选与当前节点一致" },
    { id: "independentAcceptor", kind: "invariant", context: "workOrderLifecycle", aggregate: "workOrder", term: "独立验收者不是该候选的实现者" },
    { id: "stageEvidencePresent", kind: "invariant", context: "workOrderLifecycle", aggregate: "workOrder", term: "阶段要求的证据名都存在",
      judge: "requireEvidence" },
    { id: "deliveryHasDestination", kind: "invariant", context: "workOrderLifecycle", aggregate: "workOrder", term: "交付回执带有目的地",
      judge: "requireDestination" },

    { id: "planDocument", kind: "entity", context: "planApproval", term: "修订计划" },
    { id: "planReview", kind: "aggregate", context: "planApproval", root: "planDocument", term: "计划审批" },
    { id: "submitReview", kind: "command", context: "planApproval", aggregate: "planReview", term: "提交修订审批",
      input: {
        requestedRevision: "number", authorized: "boolean", idempotencyKey: "string",
        proposalSha: "string", expectedSeq: "number",
      }, output: { outcome: "string" }, writes: ["planReview"] },
    { id: "reviewKeyPresent", kind: "invariant", context: "planApproval", aggregate: "planReview", term: "幂等键非空",
      judge: "requireKey" },

    { id: "subscriptionRecord", kind: "entity", context: "revisionSubscriptions", term: "订阅" },
    { id: "subscription", kind: "aggregate", context: "revisionSubscriptions", root: "subscriptionRecord", term: "修订订阅" },
    { id: "cancelSubscription", kind: "command", context: "revisionSubscriptions", aggregate: "subscription", term: "取消订阅",
      input: { workOrder: orderRef }, output: { cancelled: "boolean" }, writes: ["subscription"] },
    { id: "subscriptionDoesNotCancelWork", kind: "invariant", context: "revisionSubscriptions", aggregate: "subscription", term: "取消订阅不取消工单" },

    { id: "draftRecord", kind: "entity", context: "draftLifecycle", term: "本体草案" },
    { id: "ontologyDraft", kind: "aggregate", context: "draftLifecycle", root: "draftRecord", term: "本体草案" },
    { id: "voidDraft", kind: "command", context: "draftLifecycle", aggregate: "ontologyDraft", term: "作废草案",
      input: { workOrder: orderRef, digest: "string" }, output: { voided: "boolean" }, writes: ["ontologyDraft"] },
    { id: "voidIsTerminal", kind: "invariant", context: "draftLifecycle", aggregate: "ontologyDraft", term: "重复作废仍然成功",
      judge: "checkDigest" },
  ],
  machines: [
    { id: "approval", aggregate: "planReview", states: reviewStates, fields: { revision: "number" },
      rules: reviewStates.flatMap(reviewRules) },
    { id: "reviewSeq", aggregate: "planReview", states: reviewStates, fields: { seq: "number" },
      rules: reviewStates.flatMap(from => compare(from + ".seq", from, "submitReview", "seq", "expectedSeq", from, "current_seq", from, "stale_seq")) },
    { id: "reviewAuth", aggregate: "planReview", states: reviewStates, fields: { yes: "boolean" },
      rules: reviewStates.flatMap(from => compare(from + ".auth", from, "submitReview", "yes", "authorized", from, "authorized", from, "unauthorized")) },
    { id: "reviewSha", aggregate: "planReview", states: reviewStates, fields: { proposalSha: "string" },
      rules: reviewStates.flatMap(from => compare(from + ".sha", from, "submitReview", "proposalSha", "proposalSha", from, "sha_match", from, "sha_mismatch")) },
    { id: "reviewKey", aggregate: "planReview", states: reviewStates, fields: { idempotencyKey: "string" },
      rules: [
        always("awaiting_review.key", "awaiting_review", "submitReview", "awaiting_review", "accept_key"),
        always("needs_decision.key", "needs_decision", "submitReview", "needs_decision", "accept_key"),
        ...compare("reviewed.key", "reviewed", "submitReview", "idempotencyKey", "idempotencyKey", "reviewed", "replay_key", "reviewed", "key_conflict"),
      ] },
    { id: "presence", aggregate: "project", states: ["absent", "registered"], fields: { expectExists: "boolean" },
      rules: [
        ...compare("absent.exists", "absent", "registerProject", "expectExists", "exists", "registered", "registered", "absent", "missing_path"),
        always("registered.again", "registered", "registerProject", "registered", "registered"),
      ] },
    { id: "availability", aggregate: "workOrder", states: runStates, fields: {},
      rules: [
        always("claim.working", "working", "claimNode", "working", "claimed"),
        always("claim.paused", "paused", "claimNode", "paused", "paused"),
        always("claim.finished", "finished", "claimNode", "finished", "finished"),
        always("pause.working", "working", "pauseWork", "paused", "paused"),
        always("pause.paused", "paused", "pauseWork", "paused", "already_paused"),
        always("pause.finished", "finished", "pauseWork", "finished", "finished"),
        always("resume.paused", "paused", "resumeWork", "working", "resumed"),
        always("resume.working", "working", "resumeWork", "working", "not_paused"),
        always("resume.finished", "finished", "resumeWork", "finished", "finished"),
        always("receipt.working", "working", "submitReceipt", "working", "open"),
        always("receipt.paused", "paused", "submitReceipt", "paused", "paused"),
        always("receipt.finished", "finished", "submitReceipt", "finished", "finished"),
      ] },
    { id: "claimLease", aggregate: "workOrder", states: ["open"], fields: { none: "number" },
      rules: compare("lease", "open", "claimNode", "none", "lease", "open", "free", "open", "leased") },
    { id: "claimSelf", aggregate: "workOrder", states: ["open"], fields: { no: "boolean" },
      rules: compare("self", "open", "claimNode", "no", "self", "open", "clear", "open", "self") },
    { id: "receiptLease", aggregate: "workOrder", states: ["open"], fields: { lease: "number" },
      rules: compare("lease", "open", "submitReceipt", "lease", "receiptLease", "open", "lease_match", "open", "lease_mismatch") },
    { id: "receiptStage", aggregate: "workOrder", states: ["open"], fields: { currentStage: "string" },
      rules: compare("stage", "open", "submitReceipt", "currentStage", "stage", "open", "stage_match", "open", "stage_mismatch") },
    { id: "receiptRole", aggregate: "workOrder", states: ["open"], fields: { currentRole: "string" },
      rules: compare("role", "open", "submitReceipt", "currentRole", "role", "open", "role_match", "open", "role_mismatch") },
    { id: "receiptCandidate", aggregate: "workOrder", states: ["open"], fields: { currentCandidate: "string" },
      rules: compare("candidate", "open", "submitReceipt", "currentCandidate", "candidate", "open", "candidate_match", "open", "candidate_mismatch") },
    { id: "receiptActor", aggregate: "workOrder", states: ["open"], fields: { actor: "string" },
      rules: compare("actor", "open", "submitReceipt", "actor", "fixer", "open", "self", "open", "independent") },
    { id: "sourceProject", aggregate: "workOrder", states: ["open"], fields: { expectedProject: "string" },
      rules: compare("project", "open", "submitReceipt", "expectedProject", "sourceProject", "open", "project_match", "open", "project_mismatch") },
    { id: "sourceJob", aggregate: "workOrder", states: ["open"], fields: { expectedJob: "string" },
      rules: compare("job", "open", "submitReceipt", "expectedJob", "sourceJob", "open", "job_match", "open", "job_mismatch") },
    { id: "sourceRevision", aggregate: "workOrder", states: ["open"], fields: { expectedRevision: "number" },
      rules: compare("revision", "open", "submitReceipt", "expectedRevision", "sourceRevision", "open", "revision_match", "open", "revision_mismatch") },
    { id: "voidLife", aggregate: "ontologyDraft", states: ["active", "voided"], fields: {},
      rules: [
        always("void.active", "active", "voidDraft", "voided", "voided"),
        always("void.again", "voided", "voidDraft", "voided", "already_voided"),
      ] },
    { id: "voidDigest", aggregate: "ontologyDraft", states: ["active", "voided"], fields: { digest: "string" },
      rules: ["active", "voided"].flatMap(from => compare(from + ".digest", from, "voidDraft", "digest", "digest", from, "digest_match", from, "digest_mismatch")) },
  ],
} as const;

export const decidedCommands = ["submitReview"] as const;
export const judgedInvariants = [
  "canonicalProjectRoot", "stageEvidencePresent", "deliveryHasDestination", "reviewKeyPresent", "voidIsTerminal",
] as const;
