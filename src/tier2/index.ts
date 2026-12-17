import { createHash } from "node:crypto";
import { decide } from "../tier0/machine";
import { execute, validateModel } from "../tier0/v3";
import { dogOntology } from "../tier1";

// Runs the DOG Tier 1 model. Machines decide the comparisons. Functions decide the rest.
// Nothing here writes the ledger.

const model = validateModel(dogOntology);
type ReviewState = "awaiting_review" | "needs_decision" | "reviewed";
type RunState = "working" | "paused" | "finished";
type RunInput = { seq: number; paused: boolean; finished: boolean; lease: number; self: boolean };

function machine(id: string) {
  const found = dogOntology.machines.find(item => item.id === id);
  if (!found) throw new Error("未知状态机 " + id);
  return found;
}
function writes(id: string): readonly string[] {
  const command = dogOntology.concepts.find(concept => concept.id === id);
  if (!command || command.kind !== "command" || !("writes" in command)) throw new Error("未知命令 " + id);
  return command.writes;
}
function phase(paused: boolean, finished: boolean): RunState {
  if (finished) return "finished";
  if (paused) return "paused";
  return "working";
}
function must(outcome: string, ok: readonly string[]) {
  if (!ok.includes(outcome)) throw new Error(outcome);
}

export function registerProject(input: { root: string; exists: boolean; projectId: string; registered?: boolean }) {
  const state = input.registered ? "registered" : "absent";
  const presence = decide(machine("presence"), { state, fields: { expectExists: true } }, "registerProject", input);
  must(presence.outcome, ["registered"]);
  execute(model, "checkCanonicalRoot", { root: input.root, projectId: input.projectId });
  return { command: "registerProject" as const, writes: writes("registerProject"), outcome: presence.outcome };
}

export function claimNode(input: RunInput) {
  const life = decide(machine("availability"), { state: phase(input.paused, input.finished), fields: {} }, "claimNode", input);
  must(life.outcome, ["claimed"]);
  const lease = decide(machine("claimLease"), { state: "open", fields: { none: 0 } }, "claimNode", input);
  must(lease.outcome, ["free"]);
  const self = decide(machine("claimSelf"), { state: "open", fields: { no: false } }, "claimNode", input);
  must(self.outcome, ["clear"]);
  return { command: "claimNode" as const, writes: writes("claimNode") };
}

export function pauseWork(input: RunInput) {
  const life = decide(machine("availability"), { state: phase(input.paused, input.finished), fields: {} }, "pauseWork", input);
  must(life.outcome, ["paused"]);
  return { command: "pauseWork" as const, writes: writes("pauseWork"), outcome: life.outcome };
}

export function resumeWork(input: RunInput) {
  const life = decide(machine("availability"), { state: phase(input.paused, input.finished), fields: {} }, "resumeWork", input);
  must(life.outcome, ["resumed"]);
  return { command: "resumeWork" as const, writes: writes("resumeWork"), outcome: life.outcome };
}

export function submitReceipt(input: {
  stage: string; role: string; candidate: string; fixer: string; currentLease: number; receiptLease: number;
  currentStage: string; currentRole: string; currentCandidate: string; actor: string;
  sourceProject: string; sourceJob: string; sourceRevision: number;
  expectedProject: string; expectedJob: string; expectedRevision: number;
  reason: string; authorized: boolean; accepted: boolean; destination: string;
  required: string; present: string; paused: boolean; finished: boolean;
}) {
  const life = decide(machine("availability"), { state: phase(input.paused, input.finished), fields: {} }, "submitReceipt", input);
  must(life.outcome, ["open"]);
  must(decide(machine("receiptLease"), { state: "open", fields: { lease: input.currentLease } }, "submitReceipt", input).outcome, ["lease_match"]);
  must(decide(machine("receiptStage"), { state: "open", fields: { currentStage: input.currentStage } }, "submitReceipt", input).outcome, ["stage_match"]);
  must(decide(machine("receiptRole"), { state: "open", fields: { currentRole: input.currentRole } }, "submitReceipt", input).outcome, ["role_match"]);
  must(decide(machine("receiptCandidate"), { state: "open", fields: { currentCandidate: input.currentCandidate } }, "submitReceipt", input).outcome, ["candidate_match"]);
  must(decide(machine("receiptActor"), { state: "open", fields: { actor: input.actor } }, "submitReceipt", input).outcome, ["independent"]);
  must(decide(machine("sourceProject"), { state: "open", fields: { expectedProject: input.expectedProject } }, "submitReceipt", input).outcome, ["project_match"]);
  must(decide(machine("sourceJob"), { state: "open", fields: { expectedJob: input.expectedJob } }, "submitReceipt", input).outcome, ["job_match"]);
  must(decide(machine("sourceRevision"), { state: "open", fields: { expectedRevision: input.expectedRevision } }, "submitReceipt", input).outcome, ["revision_match"]);
  execute(model, "requireEvidence", { required: input.required, present: input.present });
  execute(model, "requireDestination", { destination: input.destination });
  execute(model, "requireReason", { accepted: input.accepted, reason: input.reason });
  execute(model, "authorizeS4", { stage: input.stage, accepted: input.accepted, authorized: input.authorized });
  return { command: "submitReceipt" as const, writes: writes("submitReceipt") };
}

export function submitReview(input: {
  state: ReviewState; revision: number; requestedRevision: number; currentSeq: number; expectedSeq: number;
  authorized: boolean; idempotencyKey: string; storedKey: string; proposalSha: string; storedSha: string;
}) {
  const revision = decide(machine("approval"), { state: input.state, fields: { revision: input.revision } }, "submitReview", input);
  must(revision.outcome, ["record_review", "check_replay"]);
  must(decide(machine("reviewSeq"), { state: input.state, fields: { seq: input.currentSeq } }, "submitReview", input).outcome, ["current_seq"]);
  must(decide(machine("reviewAuth"), { state: input.state, fields: { yes: true } }, "submitReview", input).outcome, ["authorized"]);
  must(decide(machine("reviewSha"), { state: input.state, fields: { proposalSha: input.storedSha } }, "submitReview", input).outcome, ["sha_match"]);
  must(decide(machine("reviewKey"), { state: input.state, fields: { idempotencyKey: input.storedKey } }, "submitReview", input).outcome,
    input.state === "reviewed" ? ["replay_key"] : ["accept_key"]);
  execute(model, "requireKey", { idempotencyKey: input.idempotencyKey });
  return { command: "submitReview" as const, writes: writes("submitReview"), outcome: revision.outcome };
}

export function cancelSubscription(workOrder: string) {
  if (!workOrder) throw new Error("缺少工单引用");
  return { command: "cancelSubscription" as const, writes: writes("cancelSubscription") };
}

export function voidDraft(input: { state: "active" | "voided"; digest: string; storedDigest: string; workOrder: string }) {
  const life = decide(machine("voidLife"), { state: input.state, fields: {} }, "voidDraft", input);
  must(life.outcome, ["voided", "already_voided"]);
  must(decide(machine("voidDigest"), { state: input.state, fields: { digest: input.storedDigest } }, "voidDraft", input).outcome, ["digest_match"]);
  execute(model, "checkDigest", { digest: input.digest });
  return { command: "voidDraft" as const, writes: writes("voidDraft"), outcome: life.outcome };
}

export function projectId(root: string) {
  return createHash("sha256").update(root).digest("hex");
}

export const covered = [
  "登记的存在与项目 id 摘要",
  "领取、暂停、恢复的状态",
  "领取时租约是否为空、是不是自己",
  "回执的阶段角色候选、租约序号、验收者、交付来源",
  "证据名列表、目的地、拒绝原因、S4 授权",
  "审批的修订号、序号、授权、提案摘要和幂等键",
  "重复作废成功，且草案摘要一致",
] as const;

export const gaps: readonly { command: string; missing: string }[] = [
  { command: "registerProject", missing: "realpath 和目录探测仍由调用方做成 exists 与 root。函数不访问文件系统。" },
  { command: "openWorkflow", missing: "S0–S12、本体版本和角色表不在这份领域本体里。" },
  { command: "lease", missing: "租约序号只做相等比较。租约如何从事件历史算出来不在本体里。" },
  { command: "submitReceipt", missing: "返修原因只要求拒绝时非空，不编码每个阶段允许退回哪里，也不编码两次后退回调查。" },
  { command: "evidence", missing: "证据仍是逗号分隔的名字列表，不是一张表。" },
  { command: "ref", missing: "引用只认 id 字符串，不核对这个 id 是否真有项目或工单。" },
  { command: "ledger", missing: "这些判定没有写回 SQLite。" },
];
